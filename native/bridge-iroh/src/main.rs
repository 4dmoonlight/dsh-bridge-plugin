//! One authenticated QUIC stream for one Bridge lease.
use std::{env, error::Error, process::ExitCode, time::Duration};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayMode,
    endpoint::{Connection, RecvStream, SendStream, presets},
};
use serde_json::{Value, json};
use tokio::{
    io::{self, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Stdin, Stdout},
    time::timeout,
};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const ALPN: &[u8] = b"dsh-bridge/1";
const MAX_LINE: usize = 24 * 1024;

enum Peer {
    Accept(EndpointId),
    Dial(EndpointAddr),
}

async fn read_line(input: &mut BufReader<Stdin>) -> Result<Value> {
    let mut line = Vec::new();
    input
        .take(MAX_LINE as u64)
        .read_until(b'\n', &mut line)
        .await?;
    if line.last() != Some(&b'\n') {
        return Err("missing or oversized control line".into());
    }
    Ok(serde_json::from_slice(&line)?)
}

async fn write_line(output: &mut Stdout, message: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&message)?;
    if line.len() >= MAX_LINE {
        return Err("oversized control line".into());
    }
    line.push(b'\n');
    output.write_all(&line).await?;
    output.flush().await?;
    Ok(())
}

async fn accept_peer(endpoint: &Endpoint, viewer: EndpointId) -> Result<Connection> {
    // The encrypted Bridge exchange pins the ephemeral QUIC identities on both ends.
    while let Some(incoming) = endpoint.accept().await {
        if let Ok(connection) = incoming.await {
            if connection.remote_id() == viewer {
                return Ok(connection);
            }
            connection.close(1u32.into(), b"unexpected peer");
        }
    }
    Err("endpoint closed".into())
}

async fn negotiate(
    input: &mut BufReader<Stdin>,
    output: &mut Stdout,
    host: bool,
) -> Result<(Endpoint, Connection, SendStream, RecvStream)> {
    let start = read_line(input).await?;
    let relay = match env::var("DSH_BRIDGE_IROH_RELAY").as_deref() {
        Ok("off") => RelayMode::Disabled,
        _ => RelayMode::Default,
    };
    // Minimal omits public DNS address publishing. Only the paired viewer needs our address.
    let endpoint = Endpoint::builder(presets::Minimal)
        .relay_mode(relay.clone())
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?;
    let peer = if host {
        if start != json!({}) {
            return Err("invalid host command".into());
        }
        if relay != RelayMode::Disabled {
            // Keep local paths usable even when the public relays are unreachable.
            let _ = timeout(Duration::from_millis(1500), endpoint.online()).await;
        }
        write_line(
            output,
            json!({"offer": serde_json::to_string(&endpoint.addr())?}),
        )
        .await?;
        let answer = read_line(input).await?;
        let viewer = answer["answer"].as_str().ok_or("missing answer")?.parse()?;
        Peer::Accept(viewer)
    } else {
        let mut remote: EndpointAddr =
            serde_json::from_str(start["offer"].as_str().ok_or("missing offer")?)?;
        let allowed = relay.relay_map();
        remote.addrs.retain(|addr| match addr {
            iroh::TransportAddr::Relay(url) => allowed.contains(url),
            iroh::TransportAddr::Ip(_) => true,
            _ => false,
        });
        if remote.is_empty() {
            return Err("no addresses".into());
        }
        write_line(output, json!({"answer": endpoint.id().to_string()})).await?;
        Peer::Dial(remote)
    };
    let setup = async {
        let connection = match peer {
            Peer::Accept(viewer) => accept_peer(&endpoint, viewer).await?,
            Peer::Dial(remote) => endpoint.connect(remote, ALPN).await?,
        };
        // QUIC streams are lazy. Exchange a private byte before telling Node that the
        // stream is ready so that neither side waits for the other's mTLS ClientHello.
        let (mut send, mut recv) = if host {
            connection.accept_bi().await?
        } else {
            connection.open_bi().await?
        };
        send.write_all(&[1]).await?;
        let mut version = [0];
        recv.read_exact(&mut version).await?;
        if version != [1] {
            return Err("unexpected transport version".into());
        }
        Ok::<_, Box<dyn Error>>((connection, send, recv))
    };
    let (connection, send, recv) = tokio::select! {
        result = setup => result?,
        _ = input.fill_buf() => return Err("stdin closed or early data".into()),
    };
    write_line(output, json!({"ready": true})).await?;
    Ok((endpoint, connection, send, recv))
}

async fn run() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() != 2 || args[0] != "iroh" || !matches!(args[1].as_str(), "host" | "viewer") {
        return Err("invalid arguments".into());
    }
    let mut input = BufReader::new(io::stdin());
    let mut output = io::stdout();
    let (endpoint, connection, mut send, mut recv) = timeout(
        Duration::from_secs(20),
        negotiate(&mut input, &mut output, args[1] == "host"),
    )
    .await??;
    // Bridge cancels a losing candidate with SIGTERM. Send QUIC CONNECTION_CLOSE
    // promptly, otherwise its peer can be left waiting out the full idle timeout.
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        _ = terminate.recv() => {}
        result = io::copy(&mut input, &mut send) => {
            result?;
            send.finish()?;
            let _ = timeout(Duration::from_secs(1), send.stopped()).await;
        }
        result = io::copy(&mut recv, &mut output) => {
            result?;
            output.flush().await?;
        }
    }
    connection.close(0u32.into(), b"");
    let _ = timeout(Duration::from_secs(1), endpoint.close()).await;
    Ok(())
}

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let success = runtime.block_on(run()).is_ok();
    // A pending blocking stdin read must not hold the helper open after the peer closes.
    runtime.shutdown_background();
    if success {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
