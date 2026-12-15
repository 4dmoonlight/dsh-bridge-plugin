package main

import (
	"context"
	"errors"
	"io"
	"os"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/types/key"
)

func tailcatStream(ctx context.Context, offer string, messages <-chan signal, timer *time.Timer, input io.Reader) error {
	derpMap := os.Getenv("DSH_BRIDGE_DERP_MAP_URL")
	if offer != "" {
		client := &tailcat.Client{Server: tailcat.Addr(offer), DERPMapURL: derpMap}
		defer client.Close()
		if err := send(signal{Answer: client.PublicKey().String()}); err != nil {
			return err
		}
		conn, err := client.DialTCPPort(ctx, 443)
		if err != nil {
			return err
		}
		return forward(conn, input, timer, pathInfo{})
	}

	// An empty allowlist means "allow everybody". Restrict it to a throwaway
	// key until the paired viewer sends its ephemeral WireGuard public key.
	server := &tailcat.Server{
		AllowedClients: []key.NodePublic{key.NewNode().Public()},
		DERPMapURL:     derpMap,
	}
	// Listen on the userspace tailcat network only. The address also contains
	// an ephemeral pre-shared key, so it must never appear in logs or argv.
	listener, err := server.Listen(ctx, "tcp", ":443")
	if err != nil {
		return err
	}
	defer server.Close()
	defer listener.Close()
	if err := send(signal{Offer: string(server.TailcatAddr())}); err != nil {
		return err
	}
	var peer key.NodePublic
	if err := peer.UnmarshalText([]byte((<-messages).Answer)); err != nil || peer.IsZero() {
		return errors.New("invalid viewer key")
	}
	server.AddAllowedClient(peer)
	conn, err := listener.Accept()
	if err != nil {
		return err
	}
	return forward(conn, input, timer, pathInfo{})
}
