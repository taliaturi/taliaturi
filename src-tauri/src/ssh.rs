use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use russh::{
    client,
    keys::{load_secret_key, HashAlg, PrivateKeyWithHashAlg},
};
use serde::{Deserialize, Serialize};
use tokio::{
    net::TcpListener,
    task::{AbortHandle, JoinHandle},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_MONGODB_PORT: u16 = 27017;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SshMethod {
    Password,
    // A private key file, with its passphrase as the secret when it has one.
    Key,
}

// How to reach the SSH server a connection goes through. Its password or the key's passphrase is
// kept in the system credential store, never here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshSettings {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub method: SshMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
    // The SSH server's key, as its SHA-256 fingerprint, recorded the first time it was reached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_key: Option<String>,
}

impl SshSettings {
    pub fn validate(&self) -> Result<(), String> {
        if self.host.trim().is_empty() {
            return Err("Enter the address of the SSH server".to_string());
        }
        if self.port == 0 {
            return Err("Enter the port of the SSH server, usually 22".to_string());
        }
        if self.username.trim().is_empty() {
            return Err("Enter the user name for the SSH server".to_string());
        }
        if self.method == SshMethod::Key && self.key_path.as_deref().is_none_or(|path| path.trim().is_empty()) {
            return Err("Choose the private key file for the SSH server".to_string());
        }
        Ok(())
    }
}

// The server MongoDB runs on, as a connection string names it: the first host, which the tunnel leads to.
pub fn tunnel_target(connection_string: &str) -> Result<(String, u16), String> {
    if connection_string.starts_with("mongodb+srv://") {
        return Err(
            "A mongodb+srv:// address can't go through an SSH tunnel. Use the mongodb:// address of one server instead, such as the primary of the replica set."
                .to_string(),
        );
    }

    let (hosts, _, _) = split(connection_string)?;
    let first = hosts.split(',').next().unwrap_or_default().trim();
    if first.is_empty() {
        return Err("The connection string names no server".to_string());
    }

    // An IPv6 address is written in brackets: [::1]:27017.
    let (host, port) = match first.strip_prefix('[') {
        Some(rest) => {
            let (host, after) = rest.split_once(']').ok_or("The server's IPv6 address is missing its closing bracket")?;
            (host.to_string(), after.strip_prefix(':'))
        }
        None => match first.rsplit_once(':') {
            Some((host, port)) => (host.to_string(), Some(port)),
            None => (first.to_string(), None),
        },
    };

    let port = match port {
        Some(port) => port.parse().map_err(|_| format!("\"{port}\" is not a port"))?,
        None => DEFAULT_MONGODB_PORT,
    };

    Ok((host, port))
}

// "mongodb://user:pass@hosts/db?options" -> (hosts, the part before them, the part after them).
fn split(connection_string: &str) -> Result<(&str, &str, &str), String> {
    let start = connection_string.find("://").ok_or("This is not a connection string: it lacks mongodb://")? + 3;
    let rest = &connection_string[start..];
    let end_of_hosts = rest.find(['/', '?']).unwrap_or(rest.len());
    let authority = &rest[..end_of_hosts];
    let hosts_start = authority.rfind('@').map(|at| at + 1).unwrap_or(0);

    Ok((
        &authority[hosts_start..],
        &connection_string[..start + hosts_start],
        &rest[end_of_hosts..],
    ))
}

// The connection string as it is used through a tunnel listening on `local_port`: a single server,
// reached directly, whose TLS certificate names the real host rather than this computer.
pub fn through_tunnel(connection_string: &str, local_port: u16) -> Result<String, String> {
    let (_, before, after) = split(connection_string)?;
    let (path, query) = match after.split_once('?') {
        Some((path, query)) => (path, query),
        None => (after, ""),
    };

    let mut options: Vec<(String, String)> = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((key, value)) => (key.to_string(), value.to_string()),
            None => (pair.to_string(), String::new()),
        })
        .collect();

    let mut set = |key: &str, value: &str| {
        options.retain(|(existing, _)| !existing.eq_ignore_ascii_case(key));
        options.push((key.to_string(), value.to_string()));
    };

    set("directConnection", "true");
    let tls = query.split('&').any(|pair| {
        let lower = pair.to_lowercase();
        lower == "tls=true" || lower == "ssl=true"
    });
    if tls {
        set("tlsAllowInvalidHostnames", "true");
    }

    let query = options.iter().map(|(key, value)| format!("{key}={value}")).collect::<Vec<_>>().join("&");
    let path = if path.is_empty() { "/" } else { path };

    Ok(format!("{before}127.0.0.1:{local_port}{path}?{query}"))
}

// Checks the SSH server's key against the one recorded, and notes the key it presented.
struct HostKeyCheck {
    expected: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
}

impl client::Handler for HostKeyCheck {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &russh::keys::PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        let accepted = self.expected.as_deref().is_none_or(|expected| expected == fingerprint);

        if let Ok(mut seen) = self.seen.lock() {
            *seen = Some(fingerprint);
        }
        Ok(accepted)
    }
}

// A local port leading, through an SSH server, to a MongoDB server. It closes when dropped.
#[derive(Debug)]
pub struct Tunnel {
    pub local_port: u16,
    // The SSH server's key, to record the first time.
    pub host_key: String,
    task: JoinHandle<()>,
    // The connections going through it, all cut when it closes; the SSH session ends with them.
    forwards: Arc<Mutex<Vec<AbortHandle>>>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
        if let Ok(forwards) = self.forwards.lock() {
            forwards.iter().for_each(AbortHandle::abort);
        }
    }
}

fn key_problem(error: russh::keys::Error, path: &str, has_passphrase: bool) -> String {
    let text = error.to_string();
    if text.to_lowercase().contains("encrypted") || text.to_lowercase().contains("passphrase") || text.to_lowercase().contains("decrypt") {
        if has_passphrase {
            format!("The passphrase doesn't open the key {path}")
        } else {
            format!("The key {path} is protected by a passphrase: enter it")
        }
    } else {
        format!("Failed to read the key {path}: {text}")
    }
}

pub async fn open(settings: &SshSettings, secret: Option<&str>, target: (String, u16)) -> Result<Tunnel, String> {
    settings.validate()?;

    let seen = Arc::new(Mutex::new(None));
    let check = HostKeyCheck { expected: settings.host_key.clone(), seen: seen.clone() };
    let config = Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        ..Default::default()
    });
    let address = (settings.host.trim().to_string(), settings.port);
    let place = format!("{}:{}", settings.host.trim(), settings.port);

    let connecting = tokio::time::timeout(CONNECT_TIMEOUT, client::connect(config, address, check));
    let connected = match connecting.await {
        Err(_) => return Err(format!("The SSH server {place} didn't answer within 15 seconds")),
        Ok(connected) => connected,
    };

    let seen_key = seen.lock().ok().and_then(|seen| seen.clone());
    let mut session = match connected {
        Ok(session) => session,
        Err(error) => {
            return Err(match (&settings.host_key, &seen_key) {
                (Some(expected), Some(seen)) if expected != seen => format!(
                    "The SSH server {place} presented a different key than before ({seen} instead of {expected}). If the server was reinstalled, forget its key in the connection's settings; otherwise someone may be in between."
                ),
                _ => format!("Failed to reach the SSH server {place}: {error}"),
            });
        }
    };
    let host_key = seen_key.unwrap_or_default();

    let username = settings.username.trim();
    let authenticated = match settings.method {
        SshMethod::Password => session
            .authenticate_password(username, secret.unwrap_or_default())
            .await
            .map_err(|error| format!("The SSH server {place} stopped while logging in: {error}"))?,
        SshMethod::Key => {
            let path = settings.key_path.as_deref().unwrap_or_default();
            let passphrase = secret.filter(|secret| !secret.is_empty());
            let key = load_secret_key(path, passphrase).map_err(|error| key_problem(error, path, passphrase.is_some()))?;
            let hash = session.best_supported_rsa_hash().await.ok().flatten().flatten();
            session
                .authenticate_publickey(username, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(|error| format!("The SSH server {place} stopped while logging in: {error}"))?
        }
    };

    if !authenticated.success() {
        return Err(match settings.method {
            SshMethod::Password => format!("The SSH server {place} refused the user name or the password"),
            SshMethod::Key => format!("The SSH server {place} refused the user name or the key"),
        });
    }

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|error| format!("Failed to open a local port for the tunnel: {error}"))?;
    let local_port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let session = Arc::new(session);
    let (target_host, target_port) = target;

    let forwards: Arc<Mutex<Vec<AbortHandle>>> = Arc::default();
    let tracked = forwards.clone();

    let task = tokio::spawn(async move {
        while let Ok((mut socket, peer)) = listener.accept().await {
            let session = session.clone();
            let target_host = target_host.clone();

            let forward = tokio::spawn(async move {
                let Ok(channel) = session
                    .channel_open_direct_tcpip(target_host, u32::from(target_port), "127.0.0.1", u32::from(peer.port()))
                    .await
                else {
                    return;
                };
                let mut stream = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
            });

            if let Ok(mut forwards) = tracked.lock() {
                forwards.retain(|forward| !forward.is_finished());
                forwards.push(forward.abort_handle());
            }
        }
    });

    Ok(Tunnel { local_port, host_key, task, forwards })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_target_is_the_first_server_of_the_string() {
        assert_eq!(tunnel_target("mongodb://ada:p@ss@db1.internal:27018,db2:27017/shop?replicaSet=rs0").unwrap(), ("db1.internal".to_string(), 27018));
        assert_eq!(tunnel_target("mongodb://10.0.0.5").unwrap(), ("10.0.0.5".to_string(), 27017));
        assert_eq!(tunnel_target("mongodb://[fd00::5]:27019/?tls=true").unwrap(), ("fd00::5".to_string(), 27019));
        assert!(tunnel_target("mongodb+srv://cluster0.example.net").unwrap_err().contains("mongodb+srv"));
        assert!(tunnel_target("mongodb://db:port").is_err());
        assert!(tunnel_target("localhost:27017").is_err());
    }

    #[test]
    fn the_string_is_pointed_at_the_tunnel() {
        assert_eq!(through_tunnel("mongodb://ada:s3cret@db1:27018,db2/shop?replicaSet=rs0", 50123).unwrap(), "mongodb://ada:s3cret@127.0.0.1:50123/shop?replicaSet=rs0&directConnection=true");
        assert_eq!(through_tunnel("mongodb://db1", 50123).unwrap(), "mongodb://127.0.0.1:50123/?directConnection=true");
        assert_eq!(
            through_tunnel("mongodb://db1/?TLS=true&directConnection=false&tlsCAFile=C:/ca.pem", 7).unwrap(),
            "mongodb://127.0.0.1:7/?TLS=true&tlsCAFile=C:/ca.pem&directConnection=true&tlsAllowInvalidHostnames=true"
        );
    }

    // The connection form writes file paths percent-encoded; the driver must read them back as paths.
    #[tokio::test]
    async fn the_driver_decodes_certificate_paths() {
        let options = mongodb::options::ClientOptions::parse("mongodb://localhost/?tls=true&tlsCAFile=C%3A%5Ccerts%5Cca%20file.pem")
            .await
            .unwrap();
        let Some(mongodb::options::Tls::Enabled(tls)) = options.tls else { panic!("TLS should be on") };

        assert_eq!(tls.ca_file_path, Some(std::path::PathBuf::from(r"C:\certs\ca file.pem")));
    }

    #[test]
    fn settings_are_checked() {
        let settings = SshSettings { host: "bastion".into(), port: 22, username: "ada".into(), method: SshMethod::Password, key_path: None, host_key: None };

        assert!(settings.validate().is_ok());
        assert!(SshSettings { host: " ".into(), ..settings.clone() }.validate().is_err());
        assert!(SshSettings { port: 0, ..settings.clone() }.validate().is_err());
        assert!(SshSettings { method: SshMethod::Key, ..settings.clone() }.validate().is_err());
        assert!(SshSettings { method: SshMethod::Key, key_path: Some("C:/keys/id_ed25519".into()), ..settings }.validate().is_ok());
    }

    #[test]
    fn settings_are_stored_by_name() {
        let json = serde_json::json!({ "host": "bastion", "port": 22, "username": "ada", "method": "key", "keyPath": "/k" });
        let settings: SshSettings = serde_json::from_value(json).unwrap();

        assert_eq!(settings.method, SshMethod::Key);
        assert_eq!(settings.host_key, None);
        assert!(!serde_json::to_string(&SshSettings { key_path: None, ..settings }).unwrap().contains("hostKey"));
    }
}
