package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"os"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
)

func webRTCStream(ctx context.Context, offer string, messages <-chan signal, timer *time.Timer, input io.Reader) error {
	config := webrtc.Configuration{ICEServers: []webrtc.ICEServer{{URLs: []string{"stun:stun.l.google.com:19302"}}}}
	if raw := os.Getenv("DSH_BRIDGE_ICE_SERVERS"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &config.ICEServers); err != nil {
			return err
		}
	}
	var settings webrtc.SettingEngine
	settings.SetIncludeLoopbackCandidate(len(config.ICEServers) == 0)
	settings.DetachDataChannels()
	settings.EnableDataChannelBlockWrite(true)
	settings.SetSCTPMaxMessageSize(chunkSize)
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	pc, err := api.NewPeerConnection(config)
	if err != nil {
		return err
	}
	defer pc.Close()
	// Both endpoints agree on stream 0. Data channels default to reliable,
	// ordered delivery; avoid a second round trip negotiating a channel.
	negotiated, id := true, uint16(0)
	channel, err := pc.CreateDataChannel("bridge", &webrtc.DataChannelInit{Negotiated: &negotiated, ID: &id})
	if err != nil {
		return err
	}
	open := make(chan struct{})
	failed := make(chan struct{})
	channel.OnOpen(func() { close(open) })
	channel.OnClose(func() { close(failed) })
	var local webrtc.SessionDescription
	if offer == "" {
		local, err = pc.CreateOffer(nil)
	} else {
		err = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer})
		if err == nil {
			local, err = pc.CreateAnswer(nil)
		}
	}
	if err != nil {
		return err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(local); err != nil {
		return err
	}
	// Exchange one SDP per direction. Retain LAN candidates even if a STUN
	// server cannot be reached before this route's gathering budget expires.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(850 * time.Millisecond):
	case <-gathered:
	}
	if offer == "" {
		if err := send(signal{Offer: pc.LocalDescription().SDP}); err != nil {
			return err
		}
		answer := (<-messages).Answer
		if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
			return err
		}
	} else if err := send(signal{Answer: pc.LocalDescription().SDP}); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-failed:
		return errors.New("data channel closed")
	case <-open:
	}
	stream, err := channel.Detach()
	if err != nil {
		return err
	}
	return forward(stream, input, timer, selectedPath(pc.SCTP().Transport().ICETransport()))
}

func candidateType(candidate *webrtc.ICECandidate) string {
	if candidate != nil {
		switch candidate.Typ {
		case webrtc.ICECandidateTypeHost, webrtc.ICECandidateTypeSrflx, webrtc.ICECandidateTypePrflx, webrtc.ICECandidateTypeRelay:
			return candidate.Typ.String()
		}
	}
	return "unknown"
}

func classifyPair(pair *webrtc.ICECandidatePair) pathInfo {
	if pair == nil {
		pair = &webrtc.ICECandidatePair{}
	}
	path := pathInfo{PathKind: "unknown", LocalType: candidateType(pair.Local), RemoteType: candidateType(pair.Remote)}
	if path.LocalType == "relay" || path.RemoteType == "relay" {
		path.PathKind = "relay"
	} else if path.LocalType != "unknown" && path.RemoteType != "unknown" {
		path.PathKind = "direct"
	}
	return path
}

// Snapshot at data-channel open. ICE direct means neither selected candidate
// uses TURN. It makes no claim about the underlying IP route.
func selectedPath(transport *webrtc.ICETransport) pathInfo {
	pair, err := transport.GetSelectedCandidatePair()
	if err != nil || pair == nil {
		return classifyPair(nil)
	}
	path := classifyPair(pair)
	// ICE's last successful connectivity check is a separate diagnostic.
	// Pion reports it in seconds. It must not replace the TLS echo RTT.
	if stats, ok := transport.GetSelectedCandidatePairStats(); ok && stats.ResponsesReceived > 0 &&
		stats.CurrentRoundTripTime > 0 && stats.CurrentRoundTripTime <= 60 {
		path.ICERTTMs = max(1, int(math.Round(stats.CurrentRoundTripTime*1000)))
	}
	if pair.Local != nil {
		path.LocalTunnel = matchesTunnel(pair.Local.Address, pair.Local.RelatedAddress)
	}
	return path
}

func isTunnelInterface(name string) bool {
	return strings.HasPrefix(name, "utun") || strings.HasPrefix(name, "tun") ||
		strings.HasPrefix(name, "wg") || strings.HasPrefix(name, "tailscale") ||
		strings.HasPrefix(name, "ppp")
}

// A match is positive evidence only. A default tunnel or a tunnel on the
// other peer can still carry the packets when there is no local match.
func matchesTunnel(address, related string) bool {
	local, base := net.ParseIP(address), net.ParseIP(related)
	interfaces, _ := net.Interfaces()
	for _, iface := range interfaces {
		if !isTunnelInterface(iface.Name) {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			if network, ok := addr.(*net.IPNet); ok && (network.IP.Equal(local) || network.IP.Equal(base)) {
				return true
			}
		}
	}
	return false
}
