package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
	"tailscale.com/derp/derpserver"
	"tailscale.com/net/stun/stuntest"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/nettype"
)

// Exercise the actual stdin/stdout contract, including cancellation without
// signaling a process, using the test executable as the helper.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && (os.Args[1] == "webrtc" || os.Args[1] == "tailcat") {
		main()
		return
	}
	os.Exit(m.Run())
}

type helper struct {
	in  io.WriteCloser
	out *bufio.Reader
}

func startHelper(t *testing.T, route, role string) helper {
	t.Helper()
	// Test.Context cancels before t.Cleanup, which would hide EOF handling bugs.
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], route, role)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		in.Close()
		kill := time.AfterFunc(2*time.Second, cancel)
		cmd.Wait()
		if !kill.Stop() || ctx.Err() == context.DeadlineExceeded {
			t.Error("helper stuck after stdin EOF")
		}
		cancel()
	})
	return helper{in, bufio.NewReader(out)}
}

func (h helper) read(t *testing.T) signal {
	t.Helper()
	line, err := h.out.ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var msg signal
	if len(line) > signalLimit || json.Unmarshal(line, &msg) != nil {
		t.Fatal("invalid signaling frame")
	}
	return msg
}

func localDERP(t *testing.T) {
	t.Setenv("IN_TS_TEST", "true")
	relay := derpserver.New(key.NewNode(), func(string, ...any) {})
	t.Cleanup(func() { relay.Close() })
	https := httptest.NewTLSServer(derpserver.Handler(relay))
	t.Cleanup(https.Close)
	stun, closeSTUN := stuntest.ServeWithPacketListener(t, nettype.Std{})
	t.Cleanup(closeSTUN)
	node := &tailcfg.DERPNode{
		Name: "test", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none",
		DERPPort: https.Listener.Addr().(*net.TCPAddr).Port, InsecureForTests: true,
		STUNPort: stun.Port, STUNTestIP: "127.0.0.1",
	}
	dm := tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
		1: {RegionID: 1, RegionCode: "local", Nodes: []*tailcfg.DERPNode{node}},
	}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(dm)
	}))
	t.Cleanup(server.Close)
	t.Setenv("DSH_BRIDGE_DERP_MAP_URL", server.URL)
}

func TestTransports(t *testing.T) {
	for _, route := range []string{"webrtc", "tailcat"} {
		t.Run(route, func(t *testing.T) {
			t.Setenv("DSH_BRIDGE_ICE_SERVERS", "[]")
			if route == "tailcat" {
				localDERP(t)
			}
			host := startHelper(t, route, "host")
			viewer := startHelper(t, route, "viewer")
			io.WriteString(host.in, "{}\n")
			json.NewEncoder(viewer.in).Encode(host.read(t))
			json.NewEncoder(host.in).Encode(viewer.read(t))
			for _, frame := range []signal{host.read(t), viewer.read(t)} {
				if !frame.Ready {
					t.Fatal("missing ready frame")
				}
				if route == "webrtc" {
					if frame.PathKind != "direct" || frame.LocalType != "host" || frame.RemoteType != "host" {
						t.Fatalf("unexpected loopback ICE pair: %+v", frame.pathInfo)
					}
				} else if frame.pathInfo != (pathInfo{}) {
					t.Fatal("non-WebRTC helper reported ICE evidence")
				}
			}
			for _, pair := range [][2]helper{{viewer, host}, {host, viewer}} {
				payload := bytes.Repeat([]byte{1, 0, '\n', 255}, 256*1024)
				written := make(chan error, 1)
				go func() {
					_, err := pair[0].in.Write(payload)
					written <- err
				}()
				got := make([]byte, len(payload))
				if _, err := io.ReadFull(pair[1].out, got); err != nil {
					t.Fatal(err)
				}
				if err := <-written; err != nil || !bytes.Equal(got, payload) {
					t.Fatal("incomplete or corrupted stream")
				}
			}
		})
	}
}

func TestTunnelInterfaces(t *testing.T) {
	for _, name := range []string{"ppp0", "ppp12", "utun3", "tun0", "wg0", "tailscale0"} {
		if !isTunnelInterface(name) {
			t.Errorf("missed tunnel %s", name)
		}
	}
	for _, name := range []string{"en0", "lo0", "eth0", "bridge0"} {
		if isTunnelInterface(name) {
			t.Errorf("misclassified %s as a tunnel", name)
		}
	}
}

func TestSelectedICEPath(t *testing.T) {
	candidate := func(kind webrtc.ICECandidateType) *webrtc.ICECandidate {
		return &webrtc.ICECandidate{Typ: kind, Address: "192.0.2.7", RelatedAddress: "192.0.2.8", Port: 12345}
	}
	host, relay := candidate(webrtc.ICECandidateTypeHost), candidate(webrtc.ICECandidateTypeRelay)
	for _, tc := range []struct {
		local, remote *webrtc.ICECandidate
		kind          string
	}{
		{host, candidate(webrtc.ICECandidateTypeSrflx), "direct"},
		{candidate(webrtc.ICECandidateTypePrflx), host, "direct"},
		{relay, host, "relay"},
		{host, relay, "relay"},
		{relay, nil, "relay"},
		{nil, host, "unknown"},
		{host, candidate(webrtc.ICECandidateTypeUnknown), "unknown"},
	} {
		path := classifyPair(&webrtc.ICECandidatePair{Local: tc.local, Remote: tc.remote})
		if path.PathKind != tc.kind {
			t.Fatalf("got %+v, expected %s", path, tc.kind)
		}
		ready, err := json.Marshal(signal{Ready: true, pathInfo: path})
		if err != nil || bytes.Contains(ready, []byte("192.0.2.")) || bytes.Contains(ready, []byte("12345")) {
			t.Fatal("ICE ready frame must omit endpoint details")
		}
	}
	if classifyPair(nil).PathKind != "unknown" {
		t.Fatal("a missing pair must not assert direct connectivity")
	}
}

func TestCancelBeforeAnswer(t *testing.T) {
	t.Setenv("DSH_BRIDGE_ICE_SERVERS", "[]")
	host := startHelper(t, "webrtc", "host")
	io.WriteString(host.in, "{}\n")
	if host.read(t).Offer == "" {
		t.Fatal("missing offer")
	}
}
