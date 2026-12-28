//! The redirector: takes the connections that the firewall turned, and joins each to where it was going. One to a host
//! with a secret header goes into the tunnel instead.

use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::mem::{size_of, zeroed};
use std::net::{
    Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, SocketAddrV4, SocketAddrV6, TcpListener, TcpStream,
    ToSocketAddrs,
};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use socket2::{Domain, Socket, Type};

use super::hello::read_name;
use crate::process::check;

/// Above the ports that Linux gives to programs, the ones that people pick, and those of tunnels.
pub const PORT: u16 = 65_443;
const HTTPS: u16 = 443;
/// On every connection that goes on from here to where it was going. The firewall turns all others, and one of these
/// turned would come back here, for ever. It is one bit, so that somebody else's mark beside it changes nothing.
pub const MARK: u32 = 0x2000_0000;

/// How long a connection waits for a tunnel that is being made again.
const TUNNEL_WAIT: Duration = Duration::from_secs(30);
const CONNECT_WAIT: Duration = Duration::from_secs(20);

/// Where connections go now.
#[derive(Default)]
pub struct Routes(Mutex<State>);

#[derive(Default)]
struct State {
    port: u16,
    hosts: HashSet<String>,
    open: HashMap<u64, Open>,
    next: u64,
}

struct Open {
    host: String,
    way: Way,
    near: TcpStream,
}

#[derive(Clone, Copy, PartialEq)]
enum Way {
    Direct,
    /// Until there is a tunnel, or a new one.
    Waiting,
    /// The tunnel at this port.
    Through(u16),
}

impl Routes {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends the connections in an older tunnel, and the direct ones to a host that has a secret header from now on.
    /// Programs open them again.
    pub fn set(&self, port: u16, hosts: Vec<String>) {
        let mut state = self.state();
        state.port = port;
        state.hosts = hosts.into_iter().collect();
        for open in state.open.values() {
            let stale = match open.way {
                Way::Direct => state.hosts.contains(&open.host),
                Way::Waiting => false,
                Way::Through(other) => other != port,
            };
            if stale {
                let _ = open.near.shutdown(Shutdown::Both);
            }
        }
    }

    /// Notes a connection, and says which way it goes. No change can come in between.
    fn enter(&self, host: &str, near: TcpStream) -> (u64, Way) {
        let mut state = self.state();
        let way = if state.hosts.contains(host) {
            Way::Waiting
        } else {
            Way::Direct
        };
        let id = state.next;
        state.next += 1;
        let host = host.to_owned();
        state.open.insert(id, Open { host, way, near });
        (id, way)
    }

    fn leave(&self, id: u64) {
        self.state().open.remove(&id);
    }

    fn port(&self) -> u16 {
        self.state().port
    }

    /// Notes that a waiting connection is in the tunnel at this port, unless there is a newer one meanwhile.
    fn entered(&self, id: u64, port: u16) -> bool {
        let mut state = self.state();
        let current = state.port == port;
        if current && let Some(open) = state.open.get_mut(&id) {
            open.way = Way::Through(port);
        }
        current
    }
}

pub fn listen(routes: &Arc<Routes>) -> io::Result<()> {
    for listener in [
        TcpListener::bind((Ipv4Addr::UNSPECIFIED, PORT))?,
        listen_v6(PORT)?,
    ] {
        let routes = Arc::clone(routes);
        thread::spawn(move || accept(&listener, &routes, original_target));
    }
    Ok(())
}

/// Std's own listener on `::` would take IPv4 as well, whose port is taken here.
fn listen_v6(port: u16) -> io::Result<TcpListener> {
    // SAFETY: plain system calls on a descriptor owned here, and an address struct for which all zeros is valid.
    unsafe {
        let fd = check(libc::socket(
            libc::AF_INET6,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC,
            0,
        ))?;
        let socket = OwnedFd::from_raw_fd(fd);
        for (level, option) in [
            (libc::IPPROTO_IPV6, libc::IPV6_V6ONLY),
            (libc::SOL_SOCKET, libc::SO_REUSEADDR),
        ] {
            set_option(fd, level, option, 1)?;
        }
        let mut address: libc::sockaddr_in6 = zeroed();
        address.sin6_family = libc::AF_INET6 as libc::sa_family_t;
        address.sin6_port = port.to_be();
        check(libc::bind(
            fd,
            (&raw const address).cast(),
            size_of::<libc::sockaddr_in6>() as libc::socklen_t,
        ))?;
        check(libc::listen(fd, 1024))?;
        Ok(TcpListener::from(socket))
    }
}

type Target = fn(&TcpStream) -> io::Result<SocketAddr>;

fn accept(listener: &TcpListener, routes: &Arc<Routes>, target: Target) {
    loop {
        let accepted = listener.accept().and_then(|(near, _)| {
            let routes = Arc::clone(routes);
            // Two for each connection, so they are small.
            thread::Builder::new()
                .stack_size(128 * 1024)
                .spawn(move || drop(handle(near, &routes, target)))
        });
        if let Err(error) = accepted {
            eprintln!("tunnels-guest: redirect: {error}");
            // Out of files or threads: let others end.
            sleep(Duration::from_millis(50));
        }
    }
}

fn handle(mut near: TcpStream, routes: &Routes, target: Target) -> io::Result<()> {
    let to = target(&near)?;
    // Somebody came here directly. Going on would come back here, for ever.
    if to.port() != HTTPS {
        return Ok(());
    }

    near.set_read_timeout(Some(Duration::from_secs(5)))?;
    let (host, first) = read_name(&mut near);
    near.set_read_timeout(None)?;
    let host = host.unwrap_or_default();

    let (id, way) = routes.enter(&host, near.try_clone()?);
    let far = match way {
        Way::Direct => connect_directly(to, &host),
        _ => connect_tunnel(routes, id),
    };
    let joined = far.and_then(|mut far| {
        far.write_all(&first)?;
        join(&near, &far)
    });
    routes.leave(id);
    joined
}

fn connect_tunnel(routes: &Routes, id: u64) -> io::Result<TcpStream> {
    let until = Instant::now() + TUNNEL_WAIT;
    loop {
        let port = routes.port();
        match TcpStream::connect((Ipv4Addr::LOCALHOST, port)) {
            Ok(far) if routes.entered(id, port) => return Ok(far),
            Ok(_) => {}
            Err(error) if Instant::now() > until => return Err(error),
            Err(_) => sleep(Duration::from_millis(200)),
        }
    }
}

/// A program that tries every address of a host took this one because we answered. When nothing is there, as on a machine
/// without IPv6, any other address of the host will do.
fn connect_directly(to: SocketAddr, host: &str) -> io::Result<TcpStream> {
    connect_marked(to).or_else(|error| {
        if host.is_empty() {
            return Err(error);
        }
        (host, HTTPS)
            .to_socket_addrs()?
            .filter(|other| *other != to)
            .find_map(|other| connect_marked(other).ok())
            .ok_or(error)
    })
}

/// A connection that can't get the mark is not made: see `MARK`.
fn connect_marked(to: SocketAddr) -> io::Result<TcpStream> {
    let socket = Socket::new(Domain::for_address(to), Type::STREAM, None)?;
    socket.set_mark(MARK)?;
    socket.connect_timeout(&to.into(), CONNECT_WAIT)?;
    Ok(socket.into())
}

/// Copies both ways until both have ended. An end of one way is passed on, and an error ends both.
fn join(near: &TcpStream, far: &TcpStream) -> io::Result<()> {
    let _ = near.set_nodelay(true);
    let _ = far.set_nodelay(true);
    // What the program asked for ends here, at its own connection.
    let _ = keep_alive(far);
    thread::scope(|scope| {
        thread::Builder::new()
            .stack_size(128 * 1024)
            .spawn_scoped(scope, || pass(near, far))?;
        pass(far, near);
        Ok(())
    })
}

/// As Go does for the proxy of our own VMs: a quiet connection isn't forgotten on the way, and one whose far end is gone
/// ends.
fn keep_alive(stream: &TcpStream) -> io::Result<()> {
    for (level, name, value) in [
        (libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, 15),
        (libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, 15),
        (libc::SOL_SOCKET, libc::SO_KEEPALIVE, 1),
    ] {
        set_option(stream.as_raw_fd(), level, name, value)?;
    }
    Ok(())
}

fn set_option(
    fd: RawFd,
    level: libc::c_int,
    name: libc::c_int,
    value: libc::c_int,
) -> io::Result<()> {
    // SAFETY: the kernel reads one number, which outlives the call.
    check(unsafe {
        libc::setsockopt(
            fd,
            level,
            name,
            (&raw const value).cast(),
            size_of::<libc::c_int>() as libc::socklen_t,
        )
    })
    .map(drop)
}

fn pass(mut from: &TcpStream, mut to: &TcpStream) {
    let mut buffer = vec![0; 32 * 1024];
    loop {
        match from.read(&mut buffer) {
            Ok(0) => {
                let _ = to.shutdown(Shutdown::Write);
                return;
            }
            Ok(count) if to.write_all(&buffer[..count]).is_ok() => {}
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            _ => break,
        }
    }
    let _ = from.shutdown(Shutdown::Both);
    let _ = to.shutdown(Shutdown::Both);
}

/// Where a connection was going before the firewall turned it here.
fn original_target(stream: &TcpStream) -> io::Result<SocketAddr> {
    // SAFETY: the kernel writes an address of the socket's own family, which each struct has room for.
    unsafe {
        if stream.local_addr()?.is_ipv4() {
            let a: libc::sockaddr_in = option(stream, libc::SOL_IP, libc::SO_ORIGINAL_DST)?;
            let ip = Ipv4Addr::from(u32::from_be(a.sin_addr.s_addr));
            Ok(SocketAddrV4::new(ip, u16::from_be(a.sin_port)).into())
        } else {
            let a: libc::sockaddr_in6 = option(stream, libc::SOL_IPV6, libc::IP6T_SO_ORIGINAL_DST)?;
            let ip = Ipv6Addr::from(a.sin6_addr.s6_addr);
            Ok(SocketAddrV6::new(ip, u16::from_be(a.sin6_port), 0, a.sin6_scope_id).into())
        }
    }
}

/// # Safety
///
/// Any bytes must be a valid `T`.
unsafe fn option<T>(stream: &TcpStream, level: libc::c_int, name: libc::c_int) -> io::Result<T> {
    unsafe {
        let mut value: T = zeroed();
        let mut size = size_of::<T>() as libc::socklen_t;
        check(libc::getsockopt(
            stream.as_raw_fd(),
            level,
            name,
            (&raw mut value).cast(),
            &raw mut size,
        ))?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A listener that greets, and repeats what it gets.
    fn repeater(greeting: &'static str) -> u16 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                thread::spawn(move || {
                    stream.write_all(greeting.as_bytes()).unwrap();
                    let _ = io::copy(&mut stream.try_clone().unwrap(), &mut stream);
                });
            }
        });
        port
    }

    /// A redirector whose every connection was going to one place.
    fn redirector(routes: &Arc<Routes>, target: Target) -> u16 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::clone(routes);
        thread::spawn(move || accept(&listener, &routes, target));
        port
    }

    /// Nobody is at this address, so what isn't for the tunnel fails there.
    fn nowhere(_: &TcpStream) -> io::Result<SocketAddr> {
        Ok(([127, 0, 0, 9], HTTPS).into())
    }

    /// The start of a connection to `key.test`.
    const HELLO: &[u8] = &[
        22, 3, 1, 0, 64, 1, 0, 0, 60, 3, 3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
        16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 0, 0, 2, 19, 1, 1, 0, 0,
        17, 0, 0, 0, 13, 0, 11, 0, 0, 8, b'k', b'e', b'y', b'.', b't', b'e', b's', b't',
    ];

    fn start(port: u16) -> TcpStream {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream.write_all(HELLO).unwrap();
        stream
    }

    fn read(stream: &mut TcpStream, count: usize) -> Vec<u8> {
        let mut content = vec![0; count];
        stream.read_exact(&mut content).unwrap();
        content
    }

    fn ended(stream: &mut TcpStream) -> bool {
        match stream.read(&mut [0; 1]) {
            Ok(count) => count == 0,
            Err(error) => error.kind() == io::ErrorKind::ConnectionReset,
        }
    }

    #[test]
    fn a_host_with_a_key_goes_into_the_tunnel() {
        let routes = Arc::new(Routes::default());
        routes.set(repeater("one"), vec!["key.test".into()]);
        let mut stream = start(redirector(&routes, nowhere));
        assert_eq!(read(&mut stream, 3), b"one");
        assert_eq!(read(&mut stream, HELLO.len()), HELLO);
        stream.write_all(b"more").unwrap();
        stream.shutdown(Shutdown::Write).unwrap();
        assert_eq!(read(&mut stream, 4), b"more");
        assert!(ended(&mut stream));

        routes.set(routes.port(), vec!["other.test".into()]);
        assert!(ended(&mut start(redirector(&routes, nowhere))));
    }

    #[test]
    fn a_new_tunnel_takes_over() {
        let routes = Arc::new(Routes::default());
        // Nobody listens there yet, or any more.
        routes.set(1, vec!["key.test".into()]);
        let port = redirector(&routes, nowhere);
        let mut waiting = start(port);
        sleep(Duration::from_millis(300));
        routes.set(repeater("one"), vec!["key.test".into()]);
        assert_eq!(read(&mut waiting, 3), b"one");
        read(&mut waiting, HELLO.len());

        // The same tunnel with another host leaves it alone.
        routes.set(routes.port(), vec!["key.test".into(), "new.test".into()]);
        waiting.write_all(b"more").unwrap();
        assert_eq!(read(&mut waiting, 4), b"more");

        routes.set(repeater("two"), vec!["key.test".into()]);
        assert!(ended(&mut waiting));
        assert_eq!(read(&mut start(port), 3), b"two");
    }

    #[test]
    fn a_first_key_ends_direct_connections() {
        let near = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut program = TcpStream::connect(near.local_addr().unwrap()).unwrap();
        let routes = Routes::default();
        let (_, way) = routes.enter("key.test", near.accept().unwrap().0);
        assert!(way == Way::Direct);
        routes.set(1, vec!["other.test".into()]);
        program
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        assert!(!ended(&mut program));
        routes.set(1, vec!["key.test".into()]);
        assert!(ended(&mut program));
    }

    #[test]
    fn the_far_end_is_asked_whether_it_is_there() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        keep_alive(&stream).unwrap();
        for (level, name, wanted) in [
            (libc::SOL_SOCKET, libc::SO_KEEPALIVE, 1),
            (libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, 15),
            (libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, 15),
        ] {
            // SAFETY: any bytes are a valid number.
            let value: libc::c_int = unsafe { option(&stream, level, name) }.unwrap();
            assert_eq!(value, wanted);
        }
    }

    #[test]
    fn what_goes_on_directly_has_the_mark() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let stream = connect_marked(listener.local_addr().unwrap()).unwrap();
        // SAFETY: any bytes are a valid number.
        let mark: u32 = unsafe { option(&stream, libc::SOL_SOCKET, libc::SO_MARK) }.unwrap();
        assert_eq!(mark, MARK);
    }

    #[test]
    fn it_never_calls_itself() {
        fn here(stream: &TcpStream) -> io::Result<SocketAddr> {
            stream.local_addr()
        }
        let routes = Arc::new(Routes::default());
        assert!(ended(&mut start(redirector(&routes, here))));
    }
}
