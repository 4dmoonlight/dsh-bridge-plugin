package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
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
	return forward(stream, input, timer)
}
