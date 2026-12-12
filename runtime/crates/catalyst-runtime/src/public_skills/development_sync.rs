//! Incremental refresh of mutable, installer-owned Skill trees before the first scan.
//! Compare bytes in bounded buffers: unchanged assets require no writes, and even
//! same-size edits with preserved timestamps are detected. Never follow symlinks.
use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Read};
use std::path::Path;

pub(super) fn sync_tree(source: &Path, destination: &Path) -> io::Result<()> {
    let existing = metadata(destination)?;
    if existing.as_ref().is_some_and(|meta| !meta.is_dir()) {
        remove_entry(destination)?;
    }
    fs::create_dir_all(destination)?;
    let mut retained = BTreeSet::new();
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if !kind.is_file() && !kind.is_dir() {
            continue;
        }
        retained.insert(entry.file_name());
        let target = destination.join(entry.file_name());
        if kind.is_dir() {
            sync_tree(&entry.path(), &target)?;
        } else {
            let source_meta = entry.metadata()?;
            let target_meta = metadata(&target)?;
            if target_meta.as_ref().is_some_and(|meta| meta.is_file())
                && same_contents(&entry.path(), &target, source_meta.len())?
            {
                if target_meta.unwrap().permissions() != source_meta.permissions() {
                    fs::set_permissions(&target, source_meta.permissions())?;
                }
                continue;
            }
            if target_meta.is_some() {
                remove_entry(&target)?;
            }
            fs::copy(entry.path(), target)?;
        }
    }
    // Only reconcile this installer's named tree; unrelated user Skills are untouched.
    for entry in fs::read_dir(destination)? {
        let entry = entry?;
        if !retained.contains(&entry.file_name()) {
            remove_entry(&entry.path())?;
        }
    }
    Ok(())
}

fn metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn remove_entry(path: &Path) -> io::Result<()> {
    if fs::symlink_metadata(path)?.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

fn same_contents(source: &Path, destination: &Path, length: u64) -> io::Result<bool> {
    let mut source = fs::File::open(source)?;
    let mut destination = fs::File::open(destination)?;
    if destination.metadata()?.len() != length {
        return Ok(false);
    }
    let mut left = [0; 16 * 1024];
    let mut right = [0; 16 * 1024];
    let mut remaining = length;
    while remaining > 0 {
        let count = remaining.min(left.len() as u64) as usize;
        source.read_exact(&mut left[..count])?;
        destination.read_exact(&mut right[..count])?;
        if left[..count] != right[..count] {
            return Ok(false);
        }
        remaining -= count as u64;
    }
    Ok(source.read(&mut left[..1])? == 0 && destination.read(&mut right[..1])? == 0)
}
