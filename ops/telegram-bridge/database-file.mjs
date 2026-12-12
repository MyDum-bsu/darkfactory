import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, chmodSync, realpathSync } from 'node:fs';
import { isAbsolute, dirname, basename, join } from 'node:path';

function secureFailure(message) {
  throw Object.assign(new Error(message), { code: 'store_insecure_or_missing' });
}

function checkPrivateDirectory(dir) {
  let st;
  try { st = lstatSync(dir); } catch { secureFailure('store directory missing'); }
  if (!st.isDirectory() || st.isSymbolicLink()) secureFailure('store directory is not a regular directory');
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) secureFailure('store directory is not private');
}

function checkSidecar(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    secureFailure('database sidecar is insecure');
  }
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || st.nlink !== 1) secureFailure('database sidecar is insecure');
  if ((st.mode & 0o077) !== 0) chmodSync(path, 0o600);
}

export function prepareDatabaseFile(dbPath) {
  if (typeof dbPath !== 'string' || !isAbsolute(dbPath)) secureFailure('database path must be absolute');
  const dir = dirname(dbPath);
  checkPrivateDirectory(dir);
  let canonicalDir;
  try { canonicalDir = realpathSync(dir); } catch { secureFailure('store directory missing'); }
  if (canonicalDir !== dir) secureFailure('store directory path is not canonical');
  checkPrivateDirectory(canonicalDir);
  const canonicalPath = join(canonicalDir, basename(dbPath));
  for (const suffix of ['-wal', '-shm', '-journal']) checkSidecar(`${canonicalPath}${suffix}`);
  let fd;
  try {
    fd = openSync(canonicalPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch {
    secureFailure('database cannot be opened securely');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1) secureFailure('database file is insecure');
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  return canonicalPath;
}
