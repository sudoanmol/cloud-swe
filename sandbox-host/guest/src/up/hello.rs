//! The host name at the start of a TLS connection, which is all that the redirector reads of it.

use std::io::{self, Read};

/// A ClientHello with post-quantum keys has about 2 KB. OpenSSL allows 128 KB, Go 64.
const MAX_HELLO: usize = 64 * 1024;
const HANDSHAKE_RECORD: u8 = 22;
const CLIENT_HELLO: u8 = 1;
const SERVER_NAME: u16 = 0;

/// Reads until the name is known or there is none, and returns all that was read with it. What isn't TLS has no name.
pub fn read_name(stream: &mut impl Read) -> (Option<String>, Vec<u8>) {
    let mut seen = Vec::new();
    let hello = read_hello(stream, &mut seen).ok().flatten();
    let name = hello.as_deref().and_then(server_name);
    (name, seen)
}

/// The body of the ClientHello, which can be spread over many records.
fn read_hello(stream: &mut impl Read, seen: &mut Vec<u8>) -> io::Result<Option<Vec<u8>>> {
    let mut hello = Vec::new();

    loop {
        if hello.len() >= 4 {
            let length = u32::from_be_bytes([0, hello[1], hello[2], hello[3]]) as usize;
            if hello[0] != CLIENT_HELLO || length > MAX_HELLO {
                return Ok(None);
            }
            if hello.len() >= 4 + length {
                return Ok(Some(hello[4..4 + length].to_vec()));
            }
        }

        // One byte first: what isn't TLS may be shorter than a record's header, and wait for an answer.
        let start = seen.len();
        take(stream, seen, 1)?;
        if seen[start] != HANDSHAKE_RECORD {
            return Ok(None);
        }
        take(stream, seen, 4)?;
        let length = u16::from_be_bytes([seen[start + 3], seen[start + 4]]) as usize;
        // Empty ones would never end.
        if length == 0 || seen.len() + length > 2 * MAX_HELLO {
            return Ok(None);
        }
        let body = seen.len();
        take(stream, seen, length)?;
        hello.extend_from_slice(&seen[body..]);
    }
}

/// Reads this many more bytes. Those that came before an error are kept.
fn take(stream: &mut impl Read, seen: &mut Vec<u8>, count: usize) -> io::Result<()> {
    if stream.take(count as u64).read_to_end(seen)? < count {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

fn server_name(hello: &[u8]) -> Option<String> {
    let mut rest = Bytes(hello);
    rest.take(2 + 32)?; // The version and the random bytes.
    rest.list8()?; // The session.
    rest.list16()?; // The ciphers.
    rest.list8()?; // The compressions.
    let mut extensions = rest.list16()?;

    loop {
        let kind = extensions.number16()?;
        let mut content = extensions.list16()?;
        if kind != SERVER_NAME {
            continue;
        }
        let mut names = content.list16()?;
        // 0 is a host name, and there is no other kind.
        if names.take(1)? != [0] {
            return None;
        }
        let name = std::str::from_utf8(names.list16()?.0).ok()?;
        // As rules have it.
        return Some(name.trim_end_matches('.').to_ascii_lowercase());
    }
}

struct Bytes<'a>(&'a [u8]);

impl<'a> Bytes<'a> {
    fn take(&mut self, count: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(count)?;
        self.0 = rest;
        Some(taken)
    }

    fn number16(&mut self) -> Option<u16> {
        self.take(2).map(|b| u16::from_be_bytes([b[0], b[1]]))
    }

    fn list8(&mut self) -> Option<Bytes<'a>> {
        let length = self.take(1)?[0] as usize;
        self.take(length).map(Bytes)
    }

    fn list16(&mut self) -> Option<Bytes<'a>> {
        let length = self.number16()? as usize;
        self.take(length).map(Bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list16(content: &[u8]) -> Vec<u8> {
        [&(content.len() as u16).to_be_bytes(), content].concat()
    }

    fn hello(name: Option<&str>) -> Vec<u8> {
        let mut extensions = [&[0, 43][..], &list16(&[2, 3, 4])].concat();
        if let Some(name) = name {
            let names = list16(&[&[0][..], &list16(name.as_bytes())].concat());
            extensions.extend([&[0, 0][..], &list16(&names)].concat());
        }
        let body = [
            &[3, 3][..],
            &[7; 32],
            &[2, 1, 1],
            &list16(&[0x13, 1]),
            &[1, 0],
            &list16(&extensions),
        ]
        .concat();
        let length = (body.len() as u32).to_be_bytes();
        [&[CLIENT_HELLO][..], &length[1..], &body].concat()
    }

    fn records(hello: &[u8], size: usize) -> Vec<u8> {
        let record = |part: &[u8]| [&[HANDSHAKE_RECORD, 3, 1][..], &list16(part)].concat();
        hello.chunks(size).flat_map(record).collect()
    }

    #[test]
    fn finds_the_name_however_it_is_cut() {
        let hello = hello(Some("API.Example.com."));
        for size in [1, 3, 4, 5, 50, 10_000] {
            let sent = records(&hello, size);
            let more = [&sent[..], b"the rest"].concat();
            let (name, seen) = read_name(&mut &more[..]);
            assert_eq!(
                name.as_deref(),
                Some("api.example.com"),
                "records of {size}"
            );
            assert_eq!(seen, sent, "records of {size}");
        }
    }

    #[test]
    fn everything_read_is_kept() {
        let whole = records(&hello(Some("api.example.com")), 10_000);
        for length in 0..whole.len() {
            let (name, seen) = read_name(&mut &whole[..length]);
            assert_eq!((name, &seen[..]), (None, &whole[..length]));
        }
    }

    #[test]
    fn what_has_no_name() {
        let endless = [HANDSHAKE_RECORD, 3, 1, 0, 0].repeat(100_000);
        let mut huge = records(
            &[&[CLIENT_HELLO, 255, 255, 255][..], &[0; 100_000]].concat(),
            16_000,
        );
        for sent in [
            b"SSH-2.0-x\r\n".to_vec(),
            b"GET / HTTP/1.1\r\n\r\n".to_vec(),
            records(&hello(None), 10_000),
            records(&[2, 0, 0, 1, 0], 10_000),
            endless,
            std::mem::take(&mut huge),
        ] {
            let (name, seen) = read_name(&mut &sent[..]);
            assert_eq!(name, None);
            assert!(sent.starts_with(&seen) && seen.len() <= 2 * MAX_HELLO);
        }
    }

    #[test]
    fn a_broken_hello_is_no_crash() {
        let good = hello(Some("api.example.com"));
        for place in 4..good.len() {
            for value in [0, 1, 127, 255] {
                let mut bad = good.clone();
                bad[place] = value;
                read_name(&mut &records(&bad, 10_000)[..]);
            }
        }
    }
}
