// One helper carries one lease. Signaling travels inside Bridge's authenticated
// channel. After the ready line, both pipes carry the unmodified inner TLS stream.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"time"
)

const (
	signalLimit = 24 * 1024
	chunkSize   = 16 * 1024
)

type signal struct {
	Offer  string `json:"offer,omitempty"`
	Answer string `json:"answer,omitempty"`
	Ready  bool   `json:"ready,omitempty"`
	pathInfo
}

// This allowlist is the only local transport metadata sent to the plugin.
// Never marshal a complete ICE pair, address, interface name or stats report.
type pathInfo struct {
	PathKind    string `json:"path_kind,omitempty"`
	LocalType   string `json:"local_type,omitempty"`
	RemoteType  string `json:"remote_type,omitempty"`
	ICERTTMs    int    `json:"ice_rtt_ms,omitempty"`
	LocalTunnel bool   `json:"local_tunnel,omitempty"`
}

func send(msg signal) error {
	b, err := json.Marshal(msg)
	if err != nil || len(b) >= signalLimit {
		return errors.New("invalid signal")
	}
	_, err = os.Stdout.Write(append(b, '\n'))
	return err
}

// Keep reading during negotiation so a cancelled route can exit on stdin EOF
// even when the peer never sends an answer. The pipe bounds early TLS data.
func readInput(host bool, messages chan<- signal, data *io.PipeWriter, cancel context.CancelFunc) {
	defer cancel()
	defer data.Close()
	defer close(messages)
	in := bufio.NewReaderSize(os.Stdin, signalLimit)
	lines := 1
	if host {
		lines++ // The host also reads the viewer's answer.
	}
	for range lines {
		line, err := in.ReadSlice('\n')
		var msg signal
		if err != nil || json.Unmarshal(line, &msg) != nil {
			return
		}
		messages <- msg
	}
	io.Copy(data, in)
}

func main() {
	log.SetOutput(io.Discard)
	if len(os.Args) != 3 || (os.Args[2] != "host" && os.Args[2] != "viewer") {
		os.Exit(2)
	}
	connect := webRTCStream
	if os.Args[1] == "tailcat" {
		connect = tailcatStream
	} else if os.Args[1] != "webrtc" {
		os.Exit(2)
	}
	host := os.Args[2] == "host"
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	input, writer := io.Pipe()
	messages := make(chan signal, 2)
	go readInput(host, messages, writer, cancel)
	timer := time.NewTimer(20 * time.Second)
	done := make(chan error, 1)
	go func() {
		first, ok := <-messages
		if !ok || host != (first.Offer == "") {
			done <- errors.New("invalid initial signal")
			return
		}
		done <- connect(ctx, first.Offer, messages, timer, input)
	}()
	// EOF or a timeout must terminate the process even during a blocking Accept.
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		os.Exit(1)
	case err := <-done:
		if err != nil {
			os.Exit(1)
		}
	}
}

func forward(conn io.ReadWriteCloser, input io.Reader, timer *time.Timer, path pathInfo) error {
	defer conn.Close()
	if !timer.Stop() || send(signal{Ready: true, pathInfo: path}) != nil {
		return errors.New("handshake cancelled")
	}
	done := make(chan error, 2)
	copyChunks := func(dst io.Writer, src io.Reader) {
		// Bypass ReaderFrom/WriterTo fast paths: each data channel write is a
		// distinct SCTP message and must fit in one receive buffer.
		_, err := io.CopyBuffer(struct{ io.Writer }{dst}, struct{ io.Reader }{src}, make([]byte, chunkSize))
		done <- err
	}
	go copyChunks(conn, input)
	go copyChunks(os.Stdout, conn)
	return <-done
}
