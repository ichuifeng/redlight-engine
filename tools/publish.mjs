// 发布 dsh-redlight-observer 到 npm registry（本机无 npm CLI，用 Node 直发）。
// 用法：先把 granular token（Bypass 2FA）写到 ~/.npm-publish-token（chmod 600），或设 NPM_TOKEN 环境变量，再：
//   node tools/publish.mjs
// 发布成功后应立即撤销 token。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PKG_NAME = 'dsh-redlight-observer';
const PKG_DIR = fileURLToPath(new URL('../dsh-plugin/', import.meta.url));
const TARBALL = '/tmp/redlight-npm/dsh-redlight-observer-0.1.0.tgz';
const TOKEN_FILE = process.env.HOME + '/.npm-publish-token';

let token = process.env.NPM_TOKEN;
if (!token) {
  try {
    token = readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    console.error('✗ 无 NPM_TOKEN 环境变量，也找不到 ~/.npm-publish-token');
    process.exit(1);
  }
}
if (!token.startsWith('npm_')) {
  console.error('✗ token 格式不对，应以 npm_ 开头');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(PKG_DIR + 'package.json', 'utf8'));
const version = pkg.version;
const tgz = readFileSync(TARBALL);
const shasum = createHash('sha1').update(tgz).digest('hex');
const integrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64');

const versionDoc = {
  ...pkg,
  dist: {
    shasum,
    integrity,
    tarball: `https://registry.npmjs.org/${PKG_NAME}/-/${PKG_NAME}-${version}.tgz`,
  },
};

const metadata = {
  _id: PKG_NAME,
  name: PKG_NAME,
  'dist-tags': { latest: version },
  versions: { [version]: versionDoc },
  _attachments: {
    [`${PKG_NAME}-${version}.tgz`]: {
      content_type: 'application/octet-stream',
      data: tgz.toString('base64'),
      length: tgz.length,
    },
  },
};

console.log(`→ PUT https://registry.npmjs.org/${PKG_NAME}  (${version})`);
const res = await fetch(`https://registry.npmjs.org/${PKG_NAME}`, {
  method: 'PUT',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'npm-command': 'publish',
  },
  body: JSON.stringify(metadata),
});

const body = await res.text();
console.log(`← HTTP ${res.status}`);
console.log(body.slice(0, 800));
if (res.ok) {
  console.log('✓ 发布请求已受理。稍后验证 dist-tags.latest。');
} else {
  console.error('✗ 发布失败，见上方响应。');
  process.exit(1);
}
