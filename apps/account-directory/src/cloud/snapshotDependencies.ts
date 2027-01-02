import { SNAPSHOT_LOCKFILE_NAMES } from "./contract";

/**
 * The Linux image includes Python 3. Run isolated from the checkout (-I).
 * Only the disposable fork reads package contents, including the final gate. The server carries the hash
 * of the inventory in the existing snapshot fingerprint field. Nothing from
 * the live checkout can declare itself verified by writing a file in it.
 */
export const SNAPSHOT_DEPS = "daex-snapshot-deps";
export const SNAPSHOT_INPUTS = [
  ...SNAPSHOT_LOCKFILE_NAMES, "package.json", "binding.gyp", "npm-shrinkwrap.json", "pnpm-workspace.yaml", "pnpm-workspace.yml", ".npmrc",
];
const treeDigest = String.raw`
# Stream large registry binaries in bounded chunks on the disposable fork.
def file_hash(stream, size, algorithm='sha256'):
    require(0 <= size <= 2 << 30)
    h = hashlib.new(algorithm)
    while size:
        remaining()
        data = stream.read(min(size, 1024*1024))
        require(data)
        h.update(data)
        size -= len(data)
    require(not stream.read(1))
    return h.digest()

def digest(root, expected=None, links=None):
    h = hashlib.sha256()
    def walk(folder):
        require(stat.S_ISDIR(folder.lstat().st_mode))
        for p in sorted(folder.iterdir()):
            remaining()
            rel = str(p.relative_to(root))
            s = p.lstat()
            # npm may leave empty scopes for omitted optional packages.
            # Only prune during harvest. rmdir rejects any remaining files.
            if expected is not None and rel not in expected and stat.S_ISDIR(s.st_mode):
                if p.name=='node_modules':
                    for scope in p.iterdir():
                        require(scope.name.startswith('@'))
                        scope.rmdir()
                else: require(p.name.startswith('@') and p.parent.name=='node_modules')
                p.rmdir()
                continue
            h.update(os.fsencode(rel)+b'\0'+str(s.st_mode).encode()+b'\0')
            if stat.S_ISDIR(s.st_mode):
                if expected is not None: require(rel in expected and expected.pop(rel) is None)
                walk(p)
            else:
                if stat.S_ISLNK(s.st_mode): value = b"L"+os.fsencode(os.readlink(p))
                else:
                    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not s.st_mode & 0o6000)
                    with p.open('rb') as stream: value = b"F"+file_hash(stream,s.st_size)
                if expected is not None:
                    wanted = expected.pop(rel)
                    require(value in wanted if isinstance(wanted,set) else value==wanted)
                    if value.startswith(b"L"): links[rel] = os.fsdecode(value[1:])
                h.update(hashlib.sha256(value).digest())
    walk(root)
    if expected is not None: require(not expected)
    return h.hexdigest()

`;

// The clean-room gate also checks for late writes, including an unexpected
// sibling of a dependency folder. No path from the inventory is followed.
export const verifySnapshotStore = String.raw`
import hashlib, json, os, stat, sys, time
from pathlib import Path
def require(ok):
    if not ok: sys.exit(1)
deadline = time.monotonic()+45
def remaining():
    require(time.monotonic()<deadline)
def regular(p,limit):
    require(p.lstat().st_size<=limit)
    return p.read_bytes()
${treeDigest}
store = Path(sys.argv[1])
require(stat.S_ISDIR(store.lstat().st_mode) and {p.name for p in store.iterdir()}=={'trees','inventory'})
require(stat.S_ISREG((store/'inventory').lstat().st_mode))
raw = regular(store/'inventory',32<<20)
require(hashlib.sha256(raw).hexdigest()==sys.argv[2])
roots = {k:v for g in json.loads(raw)['groups'].values() for k,v in g['roots'].items()}
def check(folder):
    require(stat.S_ISDIR(folder.lstat().st_mode))
    for p in folder.iterdir():
        key = str(p.relative_to(store/'trees'))
        if key in roots: require(digest(p)==roots.pop(key))
        else:
            require(any(k.startswith(key+'/') for k in roots))
            check(p)
check(store/'trees')
require(not roots)
`;

// Use npm's bundled resolver only on the disposable fork. Compare the same
// virtual and ideal trees npm ci checks, without reify, scripts or network.
const verifyGraph = String.raw`
const fs = require('node:fs');
const npm = require('node:module').createRequire(fs.realpathSync(process.argv[1]));
const Arborist = npm('@npmcli/arborist');
const { checkPlatform } = npm('npm-install-checks');
async function verify() {
  const { folder, legacy, missing } = await require('node:stream/consumers').json(process.stdin);
  const arb = new Arborist({ path: folder, legacyPeerDeps: legacy, ignoreScripts: true,
    offline: true, audit: false, save: false, packageLock: true, fetchRetries: 0 });
  const tree = await arb.loadVirtual();
  const locked = new Map([...tree.inventory].map(([key, node]) => [key, node.version]));
  await arb.buildIdealTree();
  const ideal = arb.idealTree.inventory;
  if (ideal.size !== locked.size) throw Error();
  for (const [key, node] of ideal) {
    if (!locked.has(key) || locked.get(key) !== node.version) throw Error();
  }
  // A hoisted dependency of an optional package for another platform
  // can be absent even when it has no platform restriction of its own.
  const omitted = new Set(missing);
  for (const key of missing) {
    const node = ideal.get(key);
    if (!node?.optional) throw Error();
    try { checkPlatform(node.package); } catch (e) {
      if (e.code === 'EBADPLATFORM') continue;
      throw e;
    }
    if (!node.edgesIn.size || [...node.edgesIn].some(edge => !omitted.has(edge.from.location))) throw Error();
  }
}
verify().catch(() => process.exit(1));
`;

export const harvestDependencies = String.raw`
import hashlib, json, os, stat, subprocess, sys
from pathlib import Path
names = set(${JSON.stringify(SNAPSHOT_INPUTS)})
npm = {'package-lock.json','npm-shrinkwrap.json'}
def require(ok):
    if not ok: raise ValueError('unverified dependency tree')

def git(repo, *args):
    return subprocess.check_output(['git','-C',repo,'-c','safe.directory=*',*args],
        stderr=subprocess.DEVNULL, env=dict(os.environ,GIT_NO_LAZY_FETCH='1',GIT_NO_REPLACE_OBJECTS='1'))

def regular(p, limit=32<<20):
    s = p.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_size <= limit)
    return p.read_bytes()

def directory(base, rel):
    p = base
    for part in rel.parts:
        require(part not in ('..','.git','.daex','.ade','node_modules') and '/' not in part and chr(92) not in part)
        p = p / part
        require(stat.S_ISDIR(p.lstat().st_mode) and not os.path.lexists(p/'.git'))
    return p

def inputs(repo, ref):
    result = {}
    for row in git(repo,'ls-tree','-rz',ref).split(b'\0'):
        if not row: continue
        meta, raw = row.split(b'\t',1)
        p = Path(os.fsdecode(raw))
        require('node_modules' not in p.parts)
        if p.name in names and not {'.ade','.daex'}.intersection(p.parts):
            mode,kind,oid = meta.split()
            require(mode in (b'100644',b'100755'))
            result[str(p)] = oid.decode()
    require(len(result)<=2048)
    return result

def check_inputs(base, files):
    # Compare actual bytes, including ignored additions beside a manifest.
    for parent in {Path('.')} | {Path(k).parent for k in files}:
        folder = directory(base,parent)
        for name in names:
            p, key = folder/name, str(parent/name)
            if not os.path.lexists(p) and key not in files: continue
            data = regular(p)
            require(hashlib.sha1(b'blob %d\0'%len(data)+data).hexdigest() == files.get(key))

${treeDigest}
import base64, re, shutil, tarfile, time
repo, home, store = map(Path,sys.argv[1:4])
ref = sys.argv[4]
deadline = time.monotonic()+80
def remaining():
    require(time.monotonic()<deadline)

def archive(integrity):
    require(integrity.startswith('sha512-'))
    sha = base64.b64decode(integrity[7:],validate=True).hex()
    require(len(sha)==128)
    for base in ['.npm/_cacache/_cacache','.npm/_cacache']:
        p = home/base/'content-v2/sha512'/sha[:2]/sha[2:4]/sha[4:]
        if not p.is_file() or p.resolve()!=p: continue
        with p.open('rb') as stream:
            require(file_hash(stream,p.stat().st_size,'sha512').hex()==sha)
            stream.seek(0)
            with tarfile.open(fileobj=stream,mode='r:gz') as tar:
                for entry in tar:
                    remaining()
                    if entry.isdir(): continue
                    # npm strips one component (e.g. @types archives).
                    parts = entry.name.split('/')
                    require(entry.isfile() and len(parts)>1 and not {'','..'}.intersection(parts))
                    yield Path(*parts[1:]), b"F"+file_hash(tar.extractfile(entry),entry.size)
        return
    raise ValueError()

def verify(folder, lock, files):
    wanted = json.loads(regular(folder/lock))['packages']
    record = folder/'node_modules/.package-lock.json'
    require(stat.S_ISDIR(record.parent.lstat().st_mode))
    raw = regular(record)
    installed = json.loads(raw)
    require(set(installed) <= {'name','version','lockfileVersion','requires','packages'})
    pkg = json.loads(regular(folder/'package.json'))
    require(all(installed.get(k)==pkg.get(k) for k in ('name','version')))
    require(installed.get('requires') is True and installed.get('lockfileVersion')==3)
    have = installed['packages']
    require('' in wanted and have and all(have.get(k)==v or (k not in have and v.get('optional'))
        for k,v in wanted.items() if k))
    omitted = sorted(set(wanted)-set(have)-{''})
    roots = {Path('node_modules')}
    expected = {}
    def add(p,value,bin_link=False):
        require(not p.is_absolute() and '..' not in p.parts and 'node_modules' in p.parts)
        require(not any(re.match(r'(?i)^(\.env|\.cache|\.git$|\.aws$|\.ssh$|\.npmrc$|\.netrc$|\.ade$|\.daex$|credentials?(?!\.(js|d\.ts)$)(\.|$)|.*\.(key|p12)$)',s) for s in p.parts))
        # Published test certificates are part of ssh2's registry archive.
        # Only these exact fixture paths and archive bytes can survive.
        if p.suffix.lower()=='.pem':
            require(info.get('integrity')=='sha512-wPldCk3asibAjQ/kziWQQt1Wh3PgDFpC0XpwclzKcdT1vql6KeYxf5LIt4nlFkUeR8WuphYMKqUA56X4rjbfgQ==')
            require(p.parts[-4:] in [('ssh2','test','fixtures','https_cert.pem'),('ssh2','test','fixtures','https_key.pem')])
        root = Path(*p.parts[:p.parts.index('node_modules')+1])
        roots.add(root)
        entries = expected.setdefault(root,{})
        rel = p.relative_to(root)
        # Multiple packages can declare the same command (e.g. tsc).
        # Only accept a link to one of the verified binary targets.
        if bin_link:
            entries.setdefault(str(rel),set()).add(value)
        # npm archives may repeat a file under a ./ spelling.
        elif str(rel) in entries:
            require(value.startswith(b'F') and entries[str(rel)]==value)
            return
        else: entries[str(rel)] = value
        for parent in rel.parents:
            if not parent.parts: break
            key = str(parent)
            if key in entries:
                require(entries[key] is None)
                break
            entries[key] = None
    # Rewrite only the generated record, never retain arbitrary extra bytes.
    clean = json.dumps(installed,separators=(',',':')).encode()
    add(Path('node_modules/.package-lock.json'),b'F'+hashlib.sha256(clean).digest())
    workspaces = set()
    binaries = []
    fields = ('dependencies','devDependencies','peerDependencies','peerDependenciesMeta','optionalDependencies','workspaces','bundleDependencies','bundledDependencies')
    def check_manifest(manifest, info):
        require(all(manifest.get(k)==info.get(k) for k in fields))
    check_manifest(pkg,wanted[''])
    for key,info in have.items():
        remaining()
        require(wanted.get(key)==info and key)
        p = Path(key)
        require(str(p)==key and '..' not in p.parts and not p.is_absolute())
        if 'node_modules' not in p.parts:
            require(str((folder/p/'package.json').relative_to(source)) in files)
            member = json.loads(regular(directory(folder,p)/'package.json'))
            check_manifest(member,info)
            # Workspace bins point into the checkout rather than archives.
            require('bin' not in member and 'bin' not in info)
            require(member.get('version')==info.get('version'))
            require(member.get('name',p.name)==info.get('name',p.name))
            workspaces.add(key)
            continue
        if info.get('link'):
            target = info['resolved']
            require(target in have and 'node_modules' not in Path(target).parts)
            require(p==Path('node_modules')/have[target].get('name',Path(target).name))
            add(p,b"L"+os.fsencode(os.path.relpath(target,p.parent)))
            continue
        if info.get('inBundle'):
            # These files are verified as part of the containing tarball.
            require(p.parts.count('node_modules')>1 and not info.get('bin'))
            continue
        require(re.fullmatch(r'https://registry\.npmjs\.org/[^?#]+',info['resolved']))
        for rel,value in archive(info['integrity']):
            # npm renames published .gitignore files during extraction.
            if rel.name=='.gitignore': rel = rel.with_name('.npmignore')
            add(p/rel,value)
        for name,target in info.get('bin',{}).items():
            binPath = Path(*p.parts[:len(p.parts)-p.parts[::-1].index('node_modules')])/'.bin'/name
            require('/' not in name and not os.path.isabs(target) and '..' not in Path(target).parts)
            root = Path(*p.parts[:p.parts.index('node_modules')+1])
            require(expected[root].get(str(p.relative_to(root)/target),b'').startswith(b'F'))
            binaries.append(p/target)
            add(binPath,b"L"+os.fsencode(os.path.relpath(p/target,binPath.parent)),bin_link=True)
    require(all(str(r.parent) in workspaces for r in roots if len(r.parts)>1))
    require(record.lstat().st_nlink==1)
    require(len(have)<=50000)
    require(workspaces=={v['resolved'] for v in have.values() if v.get('link')})
    patterns = pkg.get('workspaces',[])
    if isinstance(patterns,dict): patterns = patterns['packages']
    require(isinstance(patterns,list))
    members = set()
    for pattern in patterns:
        rel = Path(pattern)
        require(not rel.is_absolute() and '..' not in rel.parts and not re.search(r'[!{}?\[\]]',pattern))
        require('*' not in pattern or (rel.name=='*' and '*' not in str(rel.parent)))
        if rel.name=='*':
            parent = directory(folder,rel.parent)
            candidates = [rel.parent/p.name for p in parent.iterdir() if p.is_dir()]
        else: candidates = [rel]
        for candidate in candidates:
            if (directory(folder,candidate)/'package.json').is_file(): members.add(str(candidate))
    require(members==workspaces)
    for member in members:
        if Path(member)/'node_modules' not in roots:
            require(not os.path.lexists(folder/member/'node_modules'))
    npm_cli = shutil.which('npm')
    require(npm_cli)
    config = folder/'.npmrc'
    legacy = config.exists() and any(re.fullmatch(r'(?i)\s*legacy-peer-deps\s*=\s*true\s*',line) for line in regular(config).decode().splitlines())
    subprocess.run(['node','-e',${JSON.stringify(verifyGraph)},npm_cli],
        cwd='/', env={'PATH':os.environ['PATH'],'HOME':'/dev/null'},
        input=json.dumps(dict(folder=str(folder),legacy=legacy,missing=omitted)).encode(),
        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=10)
    record.unlink()
    record.write_bytes(clean)
    result = {}
    links = {}
    for r in sorted(roots):
        d = directory(folder,r.parent)/'node_modules'
        require(stat.S_ISDIR(d.lstat().st_mode))
        for name in ['.cache','.vite','.vite-temp','.vitest']:
            cache = d/name
            if cache.is_symlink() or cache.is_file(): cache.unlink()
            elif cache.is_dir(): shutil.rmtree(cache)
        # npm can unlink an optional platform tool's shim while pruning
        # another platform's variant. Restore only an unambiguous, verified
        # link, never overwrite a broken or substituted entry.
        for rel,choices in expected[r].items():
            if not isinstance(choices,set) or len(choices)!=1: continue
            link = d/rel
            if os.path.lexists(link): continue
            require(link.parent.resolve()==link.parent and link.parent.is_dir())
            require(any(key in omitted and link.name in want.get('bin',{}) for key,want in wanted.items()))
            link.symlink_to(os.fsdecode(next(iter(choices))[1:]))
        links[str(r)] = {}
        result[str(d.relative_to(source))] = digest(d,expected[r],links[str(r)])
    # Only after digest verified regular targets and real parent directories.
    require(all((folder/p).lstat().st_mode & stat.S_IXUSR for p in binaries))
    return dict(roots=result,workspaces=sorted(workspaces),links=links,patterns=patterns,omitted=omitted,record=hashlib.sha256(clean).hexdigest())

def sources():
    yield repo
    for name in ('.ade','.daex'):
        parent = repo/name/'worktrees'
        if parent.is_dir() and not parent.parent.is_symlink() and not parent.is_symlink():
            for p in parent.iterdir():
                if p.is_dir() and not p.is_symlink(): yield p

files = inputs(repo,ref)
groups = {}
for source in sources():
    if time.monotonic()>=deadline: break
    try: check_inputs(source,files)
    except Exception: continue
    for key in sorted(files):
        lock = Path(key)
        if time.monotonic()>=deadline: break
        if str(lock.parent/'package.json') not in files: continue
        if lock.name not in npm or str(lock.parent) in groups: continue
        if any(str(lock.parent/n) in files for n in (npm | {'pnpm-lock.yaml','pnpm-workspace.yaml','pnpm-workspace.yml','yarn.lock','bun.lock','bun.lockb'}) - {lock.name}): continue
        try:
            folder = directory(source,lock.parent)
            group = verify(folder,lock.name,files)
        except Exception: continue
        if any(os.path.lexists(store/'trees'/r) for r in group['roots']): continue
        for r in group['roots']:
            dest = store/'trees'/r
            dest.parent.mkdir(parents=True,exist_ok=True)
            os.rename(source/r,dest)
        groups[str(lock.parent)] = group
if groups:
    (store/'inventory').write_text(json.dumps(dict(files=files,groups=groups,commit=ref,lean=sys.argv[5]=='true')))
`;
