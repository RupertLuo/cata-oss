//! Bounded HTTP/1 request framing for the local auth contract fixtures.
use std::io::{self, Read};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

pub fn accept_request_connection(listener: &TcpListener) -> io::Result<(TcpStream, SocketAddr)> {
    listener.set_nonblocking(true)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match listener.accept() {
            Ok((stream, address)) => {
                stream.set_nonblocking(false)?;
                stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                return Ok((stream, address));
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "expected auth request",
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => return Err(error),
        }
    }
}

pub fn read_request(reader: &mut impl Read) -> io::Result<String> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 4096];
    loop {
        let count = reader.read(&mut chunk)?;
        if count == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "incomplete auth request",
            ));
        }
        bytes.extend_from_slice(&chunk[..count]);
        if bytes.len() > 64 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "auth fixture request too large",
            ));
        }
        if let Some(header_end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
            let headers = std::str::from_utf8(&bytes[..header_end])
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            let body_length = headers
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .map(|(_, length)| length.trim().parse::<usize>())
                .transpose()
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?
                .unwrap_or(0);
            if bytes.len() >= header_end + 4 + body_length {
                return String::from_utf8(bytes)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error));
            }
        }
    }
}

#[test]
fn reads_fragmented_headers_and_body_before_asserting_the_request() {
    let mut request = io::Cursor::new(b"POST /test HTTP/1.1\r\nContent-Len")
        .chain(io::Cursor::new(b"gth: 4\r\n\r\n"))
        .chain(io::Cursor::new(b"body"));
    assert_eq!(
        read_request(&mut request).unwrap(),
        "POST /test HTTP/1.1\r\nContent-Length: 4\r\n\r\nbody"
    );
}

#[test]
fn rejects_eof_before_the_declared_body_is_complete() {
    let mut request = io::Cursor::new(b"POST /test HTTP/1.1\r\nContent-Length: 4\r\n\r\nab");
    assert_eq!(
        read_request(&mut request).unwrap_err().kind(),
        io::ErrorKind::UnexpectedEof
    );
}
