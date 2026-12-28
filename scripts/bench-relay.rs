// A CONNECT proxy that only passes bytes on: no rules, no log, no process
// names. It is here to be measured next to earwig, as the most a rewrite of
// earwig's relay in Rust could gain. Standard library only.
//
//   rustc -O -o relay scripts/bench-relay.rs
//   RELAY_BUFFER=65536 npm run bench -- --against "exec ./relay"
//
// It prints the port it listens on, which is what `--against` reads.
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::thread;

/// With RELAY_BUFFER set, copies through a buffer of that many bytes; otherwise
/// leaves it to the standard library, which splices inside the kernel on Linux
/// and uses 8 KiB elsewhere.
fn pour(from: &mut TcpStream, to: &mut TcpStream) -> std::io::Result<u64> {
    let size: usize = std::env::var("RELAY_BUFFER").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    if size == 0 {
        return std::io::copy(from, to);
    }
    let mut buf = vec![0u8; size];
    let mut total = 0u64;
    loop {
        let n = from.read(&mut buf)?;
        if n == 0 {
            return Ok(total);
        }
        to.write_all(&buf[..n])?;
        total += n as u64;
    }
}

fn handle(mut client: TcpStream) -> std::io::Result<()> {
    client.set_nodelay(true)?;
    let mut head = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = client.read(&mut buf)?;
        if n == 0 || head.len() > 65536 {
            return Ok(());
        }
        head.extend_from_slice(&buf[..n]);
        if head.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let text = String::from_utf8_lossy(&head).into_owned();
    let mut parts = text.split_whitespace();
    if parts.next() != Some("CONNECT") {
        return client.write_all(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n");
    }
    let upstream = match TcpStream::connect(parts.next().unwrap_or("")) {
        Ok(stream) => stream,
        Err(_) => return client.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n"),
    };
    upstream.set_nodelay(true)?;
    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
    let (mut from_client, mut to_upstream) = (client.try_clone()?, upstream.try_clone()?);
    let up = thread::spawn(move || {
        let _ = pour(&mut from_client, &mut to_upstream);
        let _ = to_upstream.shutdown(Shutdown::Write);
    });
    let (mut client, mut upstream) = (client, upstream);
    let _ = pour(&mut upstream, &mut client);
    let _ = client.shutdown(Shutdown::Write);
    let _ = up.join();
    Ok(())
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--exit") {
        return;
    }
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    println!("{}", listener.local_addr().unwrap().port());
    for stream in listener.incoming().flatten() {
        thread::spawn(move || {
            let _ = handle(stream);
        });
    }
}
