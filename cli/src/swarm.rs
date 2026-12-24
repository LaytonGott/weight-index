//! Downloads from, and shares with, the people who hold a model. Sharing only
//! ever starts from the share command. A download never uploads.
use crate::client::{INVALID, Result};
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, DhtSessionConfig, ListenerOptions,
    ManagedTorrent, ManagedTorrentShared, Session, SessionOptions, TorrentMetadata,
    storage::{BoxStorageFactory, StorageFactory, StorageFactoryExt, TorrentStorage},
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::File,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use weight_index::{
    catalog::{ManifestFile, valid_hex},
    torrent::{self, LEFT_OUT, Layout},
};

/// How the registry describes a shared model. Nothing here is trusted: every
/// file is checked against its SHA-256 before it is used.
#[derive(Deserialize)]
pub struct Swarm {
    pub bt_v1_infohash: String,
    /// The torrent's own name. An older registry sends none and means the plain one.
    pub name: Option<String>,
    pub piece_length: u64,
    pub trackers: Vec<String>,
    pub magnet: String,
}

fn valid_tracker(raw: &str) -> bool {
    raw.len() <= 200
        && raw.ends_with("/announce")
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b":/.-".contains(&b))
        && url::Url::parse(raw).is_ok_and(|u| {
            matches!(u.scheme(), "udp" | "http" | "https")
                && u.path() == "/announce"
                && u.has_host()
        })
}

impl Swarm {
    fn layout<'a>(&self, repo: &str, commit: &'a str) -> Result<Layout<'a>> {
        let Some(name) = &self.name else {
            return Ok(Layout::Plain);
        };
        [Layout::Plain, Layout::OpenFace(commit)]
            .into_iter()
            .find(|layout| layout.name(repo) == *name)
            .ok_or("This model's torrent was made in a way this version does not know yet.")
    }

    /// Whether a complete download may lack this file, because the torrent never had it.
    pub fn optional(&self, repo: &str, commit: &str, file: &ManifestFile) -> bool {
        file.path == LEFT_OUT && self.layout(repo, commit) == Ok(Layout::Plain)
    }

    /// The magnet, only if it is exactly what the other fields describe.
    pub fn magnet(&self, repo: &str, commit: &str, v2: &str) -> Result<&str> {
        let mut expected = format!(
            "magnet:?xt=urn:btih:{}&xt=urn:btmh:1220{v2}&dn={}",
            self.bt_v1_infohash,
            self.layout(repo, commit)?.name(repo)
        );
        for tracker in &self.trackers {
            expected.push_str("&tr=");
            expected.extend(url::form_urlencoded::byte_serialize(tracker.as_bytes()));
        }
        if !valid_hex(&self.bt_v1_infohash, 40)
            || !valid_hex(v2, 64)
            || self.trackers.len() > 4
            || !self.trackers.iter().all(|t| valid_tracker(t))
            || self.magnet != expected
        {
            return Err(INVALID);
        }
        Ok(&self.magnet)
    }
}

/// Where to look for other people. Tests use only a fixed local address.
#[derive(Clone, Default)]
pub struct Network {
    pub local: Option<Vec<SocketAddr>>,
    /// Ask the home router to let people connect in.
    pub open_port: bool,
}

const FAILED: &str = "Could not reach the people sharing this model. Try again later.";

fn block<T>(work: impl Future<Output = Result<T>>) -> Result<T> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|_| "Cannot start the download engine.")?;
    let result = runtime.block_on(work);
    runtime.shutdown_timeout(Duration::from_secs(3));
    result
}

async fn session(folder: &Path, share: bool, network: &Network) -> Result<Arc<Session>> {
    let local = network.local.is_some();
    let mut listen = ListenerOptions {
        enable_upnp_port_forwarding: network.open_port,
        ..Default::default()
    };
    if local {
        listen.listen_addr = ([127, 0, 0, 1], 0).into();
        listen.ipv4_only = true;
    }
    Session::new_with_opts(
        folder.to_owned(),
        SessionOptions {
            // Nothing about peers is written to disk.
            dht: (!local).then(|| DhtSessionConfig {
                persistence: None,
                ..Default::default()
            }),
            persistence: None,
            disable_trackers: local,
            disable_local_service_discovery: true,
            disable_upload: !share,
            listen: share.then_some(listen),
            ..Default::default()
        },
    )
    .await
    .map_err(|_| "Cannot start the download engine.")
}

fn added(response: AddTorrentResponse) -> Result<Arc<ManagedTorrent>> {
    response.into_handle().ok_or(FAILED)
}

/// Fetch files into a private staging folder. Returns the ones the torrent has.
/// The caller must check each SHA-256 before keeping any of them.
pub fn download(
    magnet: &str,
    staging: &Path,
    manifest: &[ManifestFile],
    wanted: &[&ManifestFile],
    network: &Network,
) -> Result<Vec<String>> {
    block(async {
        let session = session(staging, false, network).await?;
        println!("Looking for people sharing this model...");
        let find = session.add_torrent(
            AddTorrent::from_url(magnet),
            Some(AddTorrentOptions {
                list_only: true,
                initial_peers: network.local.clone(),
                ..Default::default()
            }),
        );
        let found = tokio::time::timeout(Duration::from_secs(180), find)
            .await
            .map_err(|_| "Nobody sharing this model answered. Try again later.")?
            .map_err(|_| FAILED)?;
        let AddTorrentResponse::ListOnly(found) = found else {
            return Err(FAILED);
        };
        let known: HashMap<_, _> = manifest.iter().map(|f| (f.path.as_str(), f)).collect();
        let (mut indexes, mut names) = (Vec::new(), Vec::new());
        for (i, file) in found.info.iter_file_details().enumerate() {
            if file.attrs().padding {
                continue;
            }
            let path = file.filename.to_vec().join("/");
            if known
                .get(path.as_str())
                .is_none_or(|f| f.size_bytes != file.len)
            {
                return Err("The torrent lists files that are not in this model. Stopped.");
            }
            if wanted.iter().any(|f| f.path == path) {
                indexes.push(i);
                names.push(path);
            }
        }
        if indexes.is_empty() {
            return Ok(names);
        }
        let handle = added(
            session
                .add_torrent(
                    AddTorrent::from_bytes(found.torrent_bytes),
                    Some(AddTorrentOptions {
                        only_files: Some(indexes),
                        overwrite: true,
                        output_folder: Some(staging.to_string_lossy().into_owned()),
                        initial_peers: Some(match &network.local {
                            Some(peers) => peers.clone(),
                            None => found.seen_peers,
                        }),
                        ..Default::default()
                    }),
                )
                .await
                .map_err(|_| "Cannot write to the output folder.")?,
        )?;
        handle
            .wait_until_initialized()
            .await
            .map_err(|_| "Cannot write to the output folder.")?;
        let (mut last, mut moved, mut shown) = (0, Instant::now(), None::<Instant>);
        loop {
            let stats = handle.stats();
            if stats.error.is_some() {
                return Err("Download stopped. Check free space, then run it again to continue.");
            }
            if stats.finished {
                break;
            }
            if stats.progress_bytes > last {
                (last, moved) = (stats.progress_bytes, Instant::now());
            }
            if moved.elapsed() > Duration::from_secs(600) {
                return Err("No data for 10 minutes. Run it again later to continue.");
            }
            if shown.is_none_or(|t| t.elapsed() > Duration::from_secs(10)) {
                let (peers, speed) = stats.live.as_ref().map_or((0, String::new()), |l| {
                    (l.snapshot.peer_stats.live, l.download_speed.to_string())
                });
                println!(
                    "{:.1}%  {speed}  from {peers} {}",
                    100.0 * stats.progress_bytes as f64 / stats.total_bytes.max(1) as f64,
                    if peers == 1 { "person" } else { "people" }
                );
                shown = Some(Instant::now());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        session.stop().await;
        Ok(names)
    })
}

/// Reads the shared files. It cannot create, change or delete anything.
#[derive(Clone)]
struct ReadOnly {
    root: PathBuf,
    files: Vec<Option<Arc<File>>>,
}

impl StorageFactory for ReadOnly {
    type Storage = ReadOnly;
    fn create(&self, _: &ManagedTorrentShared, _: &TorrentMetadata) -> anyhow::Result<ReadOnly> {
        Ok(self.clone())
    }
    fn clone_box(&self) -> BoxStorageFactory {
        self.clone().boxed()
    }
}

impl TorrentStorage for ReadOnly {
    fn init(&mut self, _: &ManagedTorrentShared, meta: &TorrentMetadata) -> anyhow::Result<()> {
        self.files = meta
            .file_infos
            .iter()
            .map(|f| {
                if f.attrs.padding {
                    return Ok(None);
                }
                File::open(self.root.join(&f.relative_filename)).map(|f| Some(Arc::new(f)))
            })
            .collect::<std::io::Result<_>>()?;
        Ok(())
    }
    fn pread_exact(&self, id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<()> {
        let Some(Some(file)) = self.files.get(id) else {
            anyhow::bail!("no such file");
        };
        #[cfg(unix)]
        std::os::unix::fs::FileExt::read_exact_at(&**file, buf, offset)?;
        #[cfg(windows)]
        {
            let mut done = 0;
            while done < buf.len() {
                let at = offset + done as u64;
                match std::os::windows::fs::FileExt::seek_read(&**file, &mut buf[done..], at)? {
                    0 => anyhow::bail!("file is too short"),
                    n => done += n,
                }
            }
        }
        Ok(())
    }
    fn pwrite_all(&self, _: usize, _: u64, _: &[u8]) -> anyhow::Result<()> {
        anyhow::bail!("shared files are read-only")
    }
    fn remove_file(&self, _: usize, _: &Path) -> anyhow::Result<()> {
        anyhow::bail!("shared files are read-only")
    }
    fn remove_directory_if_empty(&self, _: &Path) -> anyhow::Result<()> {
        Ok(())
    }
    fn ensure_file_length(&self, _: usize, _: u64) -> anyhow::Result<()> {
        Ok(())
    }
    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        Ok(Box::new(self.clone()))
    }
}

/// Rebuild the torrent from checked local files. Works even if nobody else is sharing.
pub fn prepare(
    swarm: &Swarm,
    repo: &str,
    commit: &str,
    v2: &str,
    root: &Path,
    manifest: &[ManifestFile],
) -> Result<Vec<u8>> {
    swarm.magnet(repo, commit, v2)?;
    let layout = swarm.layout(repo, commit)?;
    let info = torrent::info(repo, layout, swarm.piece_length, manifest, |f| {
        let path = root.join(&f.path);
        if path.canonicalize()? != path {
            return Err(std::io::Error::other("linked file"));
        }
        File::open(path)
    })
    .map_err(|_| "Some files are missing or changed. Run pull again to repair the folder.")?;
    if torrent::hashes(&info) != (swarm.bt_v1_infohash.clone(), v2.to_owned()) {
        return Err("This model's torrent was made in a way this version cannot share yet.");
    }
    let mut out = b"d".to_vec();
    if !swarm.trackers.is_empty() {
        out.extend(b"13:announce-listl");
        for tracker in &swarm.trackers {
            out.extend(format!("l{}:{tracker}e", tracker.len()).bytes());
        }
        out.push(b'e');
    }
    out.extend(b"4:info");
    out.extend(info);
    out.push(b'e');
    Ok(out)
}

/// Upload until stopped. `ready` receives the listening address once sharing is on.
pub fn share(
    metainfo: Vec<u8>,
    root: &Path,
    network: &Network,
    ready: impl FnOnce(Option<SocketAddr>),
    stop: impl Future<Output = ()>,
) -> Result<u64> {
    block(async {
        let session = session(root, true, network).await?;
        let handle = added(
            session
                .add_torrent(
                    AddTorrent::from_bytes(metainfo),
                    Some(AddTorrentOptions {
                        // Stay off the network until every piece is confirmed.
                        paused: true,
                        overwrite: true,
                        output_folder: Some(root.to_string_lossy().into_owned()),
                        initial_peers: network.local.clone(),
                        storage_factory: Some(
                            ReadOnly {
                                root: root.to_owned(),
                                files: Vec::new(),
                            }
                            .boxed(),
                        ),
                        ..Default::default()
                    }),
                )
                .await
                .map_err(|_| "Cannot read the model folder.")?,
        )?;
        handle
            .wait_until_initialized()
            .await
            .map_err(|_| "Cannot read the model folder.")?;
        if !handle.stats().finished {
            return Err("Some files changed while they were being checked. Try again.");
        }
        session.unpause(&handle).await.map_err(|_| FAILED)?;
        ready(session.listen_addr());
        let status = async {
            let mut last = None;
            loop {
                let stats = handle.stats();
                if stats.error.is_some() {
                    return Err("Sharing stopped. Check the model folder and start it again.");
                }
                let now = (
                    stats.live.map_or(0, |l| l.snapshot.peer_stats.live),
                    stats.uploaded_bytes / 100_000_000,
                );
                if last != Some(now) {
                    println!(
                        "Sharing. {} connected, {:.1} GB sent.",
                        now.0,
                        now.1 as f64 / 10.0
                    );
                    last = Some(now);
                }
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        };
        tokio::select! {
            failed = status => failed,
            () = stop => {
                let sent = handle.stats().uploaded_bytes;
                session.stop().await;
                Ok(sent)
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{fs, sync::mpsc};

    const COMMIT: &str = "0123456789abcdef0123456789abcdef01234567";

    fn entry(n: usize, path: &str, data: &[u8]) -> ManifestFile {
        ManifestFile {
            file_id: n.to_string(),
            path: path.into(),
            size_bytes: data.len() as u64,
            sha256: Some(hex::encode(Sha256::digest(data))),
        }
    }

    fn model(root: &Path) -> Vec<ManifestFile> {
        let big: Vec<u8> = (0..2_500_000u32).map(|i| (i % 251) as u8).collect();
        fs::create_dir_all(root.join("part")).unwrap();
        let mut files = Vec::new();
        for (path, data) in [
            ("part/weights.bin", big.as_slice()),
            // Two files of one size leave two gaps with one name.
            ("config.json", b"{}"),
            ("same.json", b"[]"),
            ("empty", b""),
            (LEFT_OUT, b"* -text"),
        ] {
            fs::write(root.join(path), data).unwrap();
            files.push(entry(files.len(), path, data));
        }
        files
    }

    fn describe(root: &Path, files: &[ManifestFile], layout: Layout) -> (Swarm, String) {
        let info = torrent::info("org/demo", layout, 1 << 20, files, |f| {
            File::open(root.join(&f.path))
        })
        .unwrap();
        let (v1, v2) = torrent::hashes(&info);
        let tracker = "udp://tracker.example:6969/announce";
        let magnet = format!(
            "magnet:?xt=urn:btih:{v1}&xt=urn:btmh:1220{v2}&dn={}&tr=udp%3A%2F%2Ftracker.example%3A6969%2Fannounce",
            layout.name("org/demo")
        );
        let swarm = Swarm {
            bt_v1_infohash: v1,
            name: Some(layout.name("org/demo")),
            piece_length: 1 << 20,
            trackers: vec![tracker.into()],
            magnet,
        };
        (swarm, v2)
    }

    #[test]
    fn rejects_magnets_the_registry_fields_do_not_describe() {
        let dir = tempfile::tempdir().unwrap();
        let (good, v2) = describe(dir.path(), &model(dir.path()), Layout::Plain);
        assert!(good.magnet("org/demo", COMMIT, &v2).is_ok());
        // A registry from before names existed describes the plain one.
        let old = Swarm {
            name: None,
            bt_v1_infohash: good.bt_v1_infohash.clone(),
            piece_length: good.piece_length,
            trackers: good.trackers.clone(),
            magnet: good.magnet.clone(),
        };
        assert!(old.magnet("org/demo", COMMIT, &v2).is_ok());
        let (openface, hash) = describe(dir.path(), &model(dir.path()), Layout::OpenFace(COMMIT));
        assert_eq!(openface.name.as_deref(), Some("org--demo@0123456789ab"));
        assert!(openface.magnet("org/demo", COMMIT, &hash).is_ok());
        // The name must carry this exact revision.
        assert!(openface.magnet("org/demo", &"f".repeat(40), &hash).is_err());
        assert!(good.magnet("org/other", COMMIT, &v2).is_err());
        assert!(good.magnet("org/demo", COMMIT, &"0".repeat(64)).is_err());
        for (magnet, trackers) in [
            (
                good.magnet.clone() + "&x.pe=10.0.0.1:1",
                good.trackers.clone(),
            ),
            (good.magnet.clone(), vec![]),
            (good.magnet.clone(), vec!["file:///announce".into()]),
        ] {
            let bad = Swarm {
                bt_v1_infohash: good.bt_v1_infohash.clone(),
                name: good.name.clone(),
                piece_length: good.piece_length,
                magnet,
                trackers,
            };
            assert!(bad.magnet("org/demo", COMMIT, &v2).is_err());
        }
        for bad in [
            "udp://a/announce?x=1",
            "udp:///announce",
            "udp://u@a/announce",
            "udp://a/x",
        ] {
            assert!(!valid_tracker(bad), "{bad}");
        }
    }

    #[test]
    fn a_folder_that_changed_is_not_shared() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let files = model(&root);
        let (swarm, v2) = describe(&root, &files, Layout::Plain);
        assert!(prepare(&swarm, "org/demo", COMMIT, &v2, &root, &files).is_ok());
        assert!(prepare(&swarm, "org/demo", COMMIT, &"0".repeat(64), &root, &files).is_err());
        fs::write(root.join("config.json"), b"[]").unwrap();
        assert!(prepare(&swarm, "org/demo", COMMIT, &v2, &root, &files).is_err());
    }

    #[test]
    fn one_person_shares_and_another_downloads_the_exact_files() {
        exchange(Layout::Plain);
        exchange(Layout::OpenFace(COMMIT));
    }

    fn exchange(layout: Layout) {
        let (from, to) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let root = from.path().canonicalize().unwrap();
        let files = model(&root);
        let (swarm, v2) = describe(&root, &files, layout);
        let metainfo = prepare(&swarm, "org/demo", COMMIT, &v2, &root, &files).unwrap();
        let (ready, address) = mpsc::channel();
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let sharing = std::thread::spawn(move || {
            let network = Network {
                local: Some(vec![]),
                ..Default::default()
            };
            share(
                metainfo,
                &root,
                &network,
                |at| ready.send(at.unwrap()).unwrap(),
                async {
                    let _ = stopped.await;
                },
            )
        });
        let network = Network {
            local: Some(vec![address.recv().unwrap()]),
            ..Default::default()
        };
        let mut lying = files.clone();
        lying.retain(|f| f.path != "config.json");
        assert!(
            download(&swarm.magnet, to.path(), &lying, &[&files[0]], &network)
                .unwrap_err()
                .contains("not in this model")
        );
        let wanted: Vec<_> = files.iter().collect();
        let got = download(&swarm.magnet, to.path(), &files, &wanted, &network).unwrap();
        let left_out = layout == Layout::Plain;
        assert_eq!(got.len(), files.len() - usize::from(left_out));
        let missing = |f: &ManifestFile| swarm.optional("org/demo", COMMIT, f);
        assert_eq!(
            files.iter().filter(|f| missing(f)).count(),
            usize::from(left_out)
        );
        for file in files.iter().filter(|f| !missing(f)) {
            assert_eq!(
                hex::encode(Sha256::digest(
                    fs::read(to.path().join(&file.path)).unwrap()
                )),
                *file.sha256.as_ref().unwrap()
            );
        }
        assert_eq!(to.path().join(LEFT_OUT).exists(), !left_out);
        stop.send(()).unwrap();
        assert!(sharing.join().unwrap().unwrap() >= 2_500_000);
    }
}
