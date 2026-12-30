use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tempfile::{Builder, NamedTempFile};

use crate::MAX_PROJECT_BYTES;

const MAGIC: &[u8; 4] = b"PRD2";
const HEAD: &str = "latest.paintindex";
const ASSETS: &str = "assets-v2";
const TEMP_PREFIX: &str = ".asset-";
const MAX_LAYER_ID: usize = 1024;
const MAX_PREFIX: usize = 8 + 4 * 1024 * 1024;
const MAX_CATALOG: usize = 8 * 1024 * 1024;
const MAX_ASSETS: usize = 128 * 1024;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(super) struct Asset {
    pub id: String,
    pub size: usize,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Catalog {
    pub selected_id: String,
    pub assets: Vec<Asset>,
}

struct Index {
    catalog: Catalog,
    prefix: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WriteReceipt {
    pub asset_bytes: usize,
    pub index_bytes: usize,
    pub new_assets: usize,
    pub source_bytes: usize,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn asset_path(directory: &Path, id: &str) -> PathBuf {
    directory.join(format!("{id}.blob"))
}

fn check_catalog(catalog: &Catalog, prefix_bytes: usize) -> io::Result<()> {
    if catalog.selected_id.len() > MAX_LAYER_ID
        || !(8..=MAX_PREFIX).contains(&prefix_bytes)
        || catalog.assets.len() > MAX_ASSETS
    {
        return Err(invalid("自动保存清单超出上限。"));
    }
    let mut total = prefix_bytes;
    let mut seen = HashMap::new();
    for asset in &catalog.assets {
        if !valid_id(&asset.id)
            || asset.size == 0
            || asset.size > MAX_PROJECT_BYTES - total
            || seen
                .insert(asset.id.as_str(), asset.size)
                .is_some_and(|size| size != asset.size)
        {
            return Err(invalid("自动保存资源清单无效。"));
        }
        total += asset.size;
    }
    Ok(())
}

fn check_prefix(prefix: &[u8]) -> io::Result<()> {
    if prefix.len() < 8
        || !prefix.starts_with(b"PNT1")
        || u32::from_le_bytes(prefix[4..8].try_into().unwrap()) as usize != prefix.len() - 8
    {
        return Err(invalid("自动保存中的项目清单无效。"));
    }
    Ok(())
}

impl Index {
    fn load(root: &Path) -> io::Result<Option<Self>> {
        let file = match File::open(root.join(HEAD)) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.take((8 + MAX_CATALOG + MAX_PREFIX + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() < 8 || !bytes.starts_with(MAGIC) {
            return Err(invalid("自动保存索引格式无效。"));
        }
        let length = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        if length > MAX_CATALOG || length > bytes.len() - 8 {
            return Err(invalid("自动保存索引不完整。"));
        }
        let prefix = bytes.split_off(8 + length);
        let catalog = serde_json::from_slice(&bytes[8..])?;
        check_catalog(&catalog, prefix.len())?;
        check_prefix(&prefix)?;
        Ok(Some(Self { catalog, prefix }))
    }

    fn publish(&self, root: &Path, directory: &Path) -> io::Result<usize> {
        let catalog = serde_json::to_vec(&self.catalog)?;
        if catalog.len() > MAX_CATALOG {
            return Err(invalid("自动保存索引超出上限。"));
        }
        let mut bytes = Vec::with_capacity(8 + catalog.len() + self.prefix.len());
        bytes.extend_from_slice(MAGIC);
        bytes.extend_from_slice(&(catalog.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&catalog);
        bytes.extend_from_slice(&self.prefix);
        let mut file = Builder::new().prefix(TEMP_PREFIX).tempfile_in(directory)?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist(root.join(HEAD))?;
        sync_directory(root)?;
        Ok(bytes.len())
    }
}

fn lock(root: &Path) -> io::Result<File> {
    fs::create_dir_all(root)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(".recovery.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "另一份 Paint 草稿正在读取或保存。",
        )),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn remove_file(path: &Path) -> io::Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn reap(directory: &Path, assets: &[Asset]) {
    let retained: HashSet<_> = assets.iter().map(|asset| asset.id.as_str()).collect();
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with(TEMP_PREFIX)
            || name
                .strip_suffix(".blob")
                .is_some_and(|id| valid_id(id) && !retained.contains(id))
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub(super) struct Reader {
    _lock: File,
    directory: PathBuf,
    index: Index,
    file: Option<(usize, File)>,
}

impl Reader {
    pub fn open(root: &Path) -> io::Result<Option<Self>> {
        let lock = lock(root)?;
        Ok(Index::load(root)?.map(|index| Self {
            _lock: lock,
            directory: root.join(ASSETS),
            index,
            file: None,
        }))
    }

    pub fn catalog(&self) -> &Catalog {
        &self.index.catalog
    }

    pub fn prefix(&self) -> &[u8] {
        &self.index.prefix
    }

    pub fn read(&mut self, index: usize, offset: usize, length: usize) -> io::Result<Vec<u8>> {
        let asset = self
            .index
            .catalog
            .assets
            .get(index)
            .ok_or_else(|| invalid("自动保存资源索引无效。"))?;
        if offset > asset.size || length > asset.size - offset {
            return Err(invalid("自动保存资源读取范围无效。"));
        }
        if self
            .file
            .as_ref()
            .is_none_or(|(active, _)| *active != index)
        {
            let file = File::open(asset_path(&self.directory, &asset.id))?;
            let metadata = file.metadata()?;
            if !metadata.is_file() || metadata.len() != asset.size as u64 {
                return Err(invalid("自动保存资源不完整。"));
            }
            self.file = Some((index, file));
        }
        let (_, file) = self.file.as_mut().unwrap();
        let mut bytes = vec![0; length];
        file.seek(SeekFrom::Start(offset as u64))?;
        file.read_exact(&mut bytes)?;
        Ok(bytes)
    }
}

pub(super) struct Update {
    _lock: File,
    root: PathBuf,
    directory: PathBuf,
    index: Index,
    prefix_bytes: usize,
    missing: Vec<usize>,
    next: usize,
    active: Option<(NamedTempFile, usize)>,
    asset_bytes: usize,
    source_bytes: usize,
    copied_assets: usize,
}

impl Update {
    pub fn start(root: &Path, catalog: Catalog, prefix_bytes: usize) -> io::Result<Self> {
        check_catalog(&catalog, prefix_bytes)?;
        let lock = lock(root)?;
        let directory = root.join(ASSETS);
        fs::create_dir_all(&directory)?;
        let previous = Index::load(root)?;
        reap(
            &directory,
            previous
                .as_ref()
                .map_or(&[], |index| index.catalog.assets.as_slice()),
        );
        let mut missing = Vec::new();
        let mut visited = HashSet::new();
        for (slot, asset) in catalog.assets.iter().enumerate() {
            if !visited.insert(asset.id.as_str()) {
                continue;
            }
            match fs::symlink_metadata(asset_path(&directory, &asset.id)) {
                Ok(info) if info.is_file() && info.len() == asset.size as u64 => {}
                Ok(_) => return Err(invalid("自动保存资源不完整。")),
                Err(error) if error.kind() == io::ErrorKind::NotFound => missing.push(slot),
                Err(error) => return Err(error),
            }
        }
        Ok(Self {
            _lock: lock,
            root: root.to_owned(),
            directory,
            index: Index {
                catalog,
                prefix: Vec::with_capacity(prefix_bytes),
            },
            prefix_bytes,
            missing,
            next: 0,
            active: None,
            asset_bytes: 0,
            source_bytes: 0,
            copied_assets: 0,
        })
    }

    pub fn missing(&self) -> &[usize] {
        &self.missing
    }

    pub fn copy_sources(
        &mut self,
        sources: &HashMap<usize, crate::read_stream::SnapshotRange>,
    ) -> io::Result<()> {
        let mut pending = Vec::new();
        for index in self.missing.drain(..) {
            let Some(source) = sources.get(&index) else {
                pending.push(index);
                continue;
            };
            let asset = &self.index.catalog.assets[index];
            let mut file = Builder::new()
                .prefix(TEMP_PREFIX)
                .tempfile_in(&self.directory)?;
            source.copy_to(file.as_file_mut())?;
            file.as_file().sync_all()?;
            file.persist_noclobber(asset_path(&self.directory, &asset.id))?;
            self.asset_bytes += asset.size;
            self.source_bytes += asset.size;
            self.copied_assets += 1;
        }
        self.missing = pending;
        Ok(())
    }

    pub fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        let prefix = bytes.len().min(self.prefix_bytes - self.index.prefix.len());
        self.index.prefix.extend_from_slice(&bytes[..prefix]);
        let mut rest = &bytes[prefix..];
        while !rest.is_empty() {
            let slot = *self
                .missing
                .get(self.next)
                .ok_or_else(|| invalid("自动保存收到过多资源数据。"))?;
            let asset = &self.index.catalog.assets[slot];
            if self.active.is_none() {
                self.active = Some((
                    Builder::new()
                        .prefix(TEMP_PREFIX)
                        .tempfile_in(&self.directory)?,
                    0,
                ));
            }
            let (file, received) = self.active.as_mut().unwrap();
            let count = rest.len().min(asset.size - *received);
            file.write_all(&rest[..count])?;
            *received += count;
            self.asset_bytes += count;
            rest = &rest[count..];
            if *received == asset.size {
                let (file, _) = self.active.take().unwrap();
                file.as_file().sync_all()?;
                file.persist_noclobber(asset_path(&self.directory, &asset.id))?;
                self.next += 1;
            }
        }
        Ok(())
    }

    pub fn commit(self, legacy: &Path) -> io::Result<WriteReceipt> {
        if self.index.prefix.len() != self.prefix_bytes || self.next != self.missing.len() {
            return Err(invalid("自动保存副本不完整。"));
        }
        check_prefix(&self.index.prefix)?;
        // Make the new asset names durable before an index can point to them.
        if self.asset_bytes > 0 {
            sync_directory(&self.directory)?;
        }
        let index_bytes = self.index.publish(&self.root, &self.directory)?;
        if remove_file(legacy)? {
            sync_directory(&self.root)?;
        }
        reap(&self.directory, &self.index.catalog.assets);
        Ok(WriteReceipt {
            asset_bytes: self.asset_bytes,
            index_bytes,
            new_assets: self.missing.len() + self.copied_assets,
            source_bytes: self.source_bytes,
        })
    }
}

pub(super) fn clear(root: &Path, legacy: &Path) -> io::Result<()> {
    let _lock = lock(root)?;
    // Remove the legacy fallback first so an interrupted clear cannot resurrect it.
    if remove_file(legacy)? {
        sync_directory(root)?;
    }
    if remove_file(&root.join(HEAD))? {
        sync_directory(root)?;
    }
    reap(&root.join(ASSETS), &[]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREFIX: &[u8] = b"PNT1\x02\x00\x00\x00{}";

    fn asset(id: u8, size: usize) -> Asset {
        Asset {
            id: format!("{id:032x}"),
            size,
        }
    }

    fn catalog(active: &str, assets: Vec<Asset>) -> Catalog {
        Catalog {
            selected_id: active.into(),
            assets,
        }
    }

    #[test]
    fn publishes_only_missing_assets_and_prunes_removed_revisions() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let legacy = root.join("latest.paintdraft");
        let original = asset(1, 8);
        let tile = asset(2, 4);
        let replacement = asset(3, 3);
        let mut first = Update::start(
            root,
            catalog(
                "base",
                vec![original.clone(), tile.clone(), original.clone()],
            ),
            PREFIX.len(),
        )
        .unwrap();
        assert_eq!(first.missing(), &[0, 1]);
        first.append(&PREFIX[..7]).unwrap();
        first
            .append(&[&PREFIX[7..], b"originalold"].concat())
            .unwrap();
        first.append(b"!").unwrap();
        fs::write(&legacy, b"legacy").unwrap();
        let written = first.commit(&legacy).unwrap();
        assert_eq!(written.asset_bytes, 12);
        assert_eq!(written.new_assets, 2);
        assert_eq!(
            written.index_bytes as u64,
            fs::metadata(root.join(HEAD)).unwrap().len()
        );
        assert!(!legacy.exists());

        let mut next = Update::start(
            root,
            catalog("ink", vec![replacement.clone(), original.clone()]),
            PREFIX.len(),
        )
        .unwrap();
        assert_eq!(next.missing(), &[0]);
        next.append(&[PREFIX, b"new"].concat()).unwrap();
        let written = next.commit(&legacy).unwrap();
        assert_eq!((written.asset_bytes, written.new_assets), (3, 1));
        let assets = root.join(ASSETS);
        assert!(!asset_path(&assets, &tile.id).exists());
        let mut reader = Reader::open(root).unwrap().unwrap();
        assert_eq!(reader.catalog().selected_id, "ink");
        assert_eq!(reader.prefix(), PREFIX);
        assert_eq!(reader.read(1, 1, 4).unwrap(), b"rigi");
        assert_eq!(reader.read(0, 0, 3).unwrap(), b"new");
        assert!(reader.read(0, 1, 3).is_err());
    }

    #[test]
    fn interrupted_update_keeps_the_committed_index_and_can_be_retried() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let legacy = root.join("latest.paintdraft");
        let original = asset(1, 4);
        let next_tile = asset(2, 3);
        let last_tile = asset(3, 3);
        let mut first = Update::start(
            root,
            catalog("before", vec![original.clone()]),
            PREFIX.len(),
        )
        .unwrap();
        first.append(&[PREFIX, b"base"].concat()).unwrap();
        first.commit(&legacy).unwrap();
        let next = catalog(
            "after",
            vec![original.clone(), next_tile.clone(), last_tile],
        );
        let mut pending = Update::start(root, next.clone(), PREFIX.len()).unwrap();
        assert_eq!(pending.missing(), &[1, 2]);
        pending.append(&[PREFIX, b"newp"].concat()).unwrap();
        assert!(Reader::open(root).is_err());
        // A killed writer can leave both an unindexed complete asset and a temporary file.
        pending
            .active
            .take()
            .unwrap()
            .0
            .into_temp_path()
            .keep()
            .unwrap();
        drop(pending);

        let mut reader = Reader::open(root).unwrap().unwrap();
        assert_eq!(reader.catalog().selected_id, "before");
        assert_eq!(reader.read(0, 0, 4).unwrap(), b"base");
        drop(reader);
        let mut retry = Update::start(root, next, PREFIX.len()).unwrap();
        assert_eq!(retry.missing(), &[1, 2]);
        assert_eq!(fs::read_dir(root.join(ASSETS)).unwrap().count(), 1);
        retry.append(&[PREFIX, b"newend"].concat()).unwrap();
        retry.commit(&legacy).unwrap();
        clear(root, &legacy).unwrap();
        assert!(Reader::open(root).unwrap().is_none());
        assert_eq!(fs::read_dir(root.join(ASSETS)).unwrap().count(), 0);
    }

    #[test]
    fn rejects_invalid_assets_and_incomplete_or_invalid_project_updates() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let legacy = root.join("latest.paintdraft");
        assert!(Update::start(
            root,
            catalog(
                "",
                vec![Asset {
                    id: "../escape".into(),
                    size: 4
                }]
            ),
            PREFIX.len()
        )
        .is_err());
        assert!(Update::start(
            root,
            catalog("", vec![asset(1, 4), asset(1, 5)]),
            PREFIX.len()
        )
        .is_err());
        let mut pending =
            Update::start(root, catalog("", vec![asset(1, 4)]), PREFIX.len()).unwrap();
        pending.append(PREFIX).unwrap();
        assert!(pending.commit(&legacy).is_err());

        let mut pending = Update::start(root, catalog("", Vec::new()), PREFIX.len()).unwrap();
        pending.append(b"bad prefix").unwrap();
        assert!(pending.commit(&legacy).is_err());
        assert!(Reader::open(root).unwrap().is_none());
    }
}
