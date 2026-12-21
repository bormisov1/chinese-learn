import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH, BUNDLE_ID, APPLE_TEAM_ID, RUNNER_TEMP, GITHUB_ENV, GITHUB_RUN_NUMBER } = process.env;
for (const name of ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_PATH', 'BUNDLE_ID', 'APPLE_TEAM_ID', 'RUNNER_TEMP', 'GITHUB_ENV']) {
  if (!process.env[name]) throw new Error(`Missing environment variable ${name}`);
}

const privateKey = fs.readFileSync(ASC_KEY_PATH, 'utf8');
let cachedJwt = null;
let jwtExpiresAt = 0;

function getJwt() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedJwt && now < jwtExpiresAt - 60) return cachedJwt;
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: ASC_ISSUER_ID, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' })).toString('base64url');
  const signer = crypto.createSign('SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  cachedJwt = `${header}.${payload}.${signature}`;
  jwtExpiresAt = now + 1200;
  return cachedJwt;
}

async function asc(endpoint, options = {}, attempt = 1) {
  const response = await fetch(`https://api.appstoreconnect.apple.com/v1${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${getJwt()}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (response.status === 429 || response.status >= 500) {
    if (attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
      return asc(endpoint, options, attempt + 1);
    }
  }
  const text = await response.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!response.ok) {
    const detail = (body.errors || []).map((e) => `${e.code}: ${e.title} — ${e.detail}`).join('; ') || text;
    throw new Error(`App Store Connect ${options.method || 'GET'} ${endpoint} failed (${response.status}): ${detail}`);
  }
  return body;
}

function run(command, args, options = {}) {
  return (execFileSync(command, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options }) || '').trim();
}

const bundleLookup = await asc(`/bundleIds?filter[identifier]=${encodeURIComponent(BUNDLE_ID)}&limit=1`);
const bundleResource = bundleLookup.data?.[0];
if (!bundleResource) throw new Error(`Bundle ID ${BUNDLE_ID} was not found in App Store Connect.`);

const existing = await asc('/certificates?filter[certificateType]=IOS_DISTRIBUTION,DISTRIBUTION&limit=200');
const certificates = existing.data || [];
const profileName = `CI App Store ${BUNDLE_ID} ${GITHUB_RUN_NUMBER || Date.now()}`;
const p12File = path.join(RUNNER_TEMP, 'distribution.p12');
let certificate;
let p12Password;

if (process.env.IOS_SIGNING_CERTIFICATE_BASE64 && process.env.IOS_SIGNING_CERTIFICATE_PASSWORD) {
  p12Password = process.env.IOS_SIGNING_CERTIFICATE_PASSWORD;
  fs.writeFileSync(p12File, Buffer.from(process.env.IOS_SIGNING_CERTIFICATE_BASE64, 'base64'));
  const pem = run('openssl', ['pkcs12', '-in', p12File, '-passin', `pass:${p12Password}`, '-nokeys', '-clcerts']);
  const certPemFile = path.join(RUNNER_TEMP, 'distribution.pem');
  fs.writeFileSync(certPemFile, pem);
  const serial = run('openssl', ['x509', '-in', certPemFile, '-noout', '-serial']).replace(/^serial=/i, '').toUpperCase();
  certificate = certificates.find((item) => String(item.attributes.serialNumber || '').toUpperCase() === serial);
  if (!certificate) throw new Error(`The provided .p12 certificate (serial ${serial}) was not found in App Store Connect.`);
  console.log(`Using existing distribution certificate ${certificate.id} (${certificate.attributes.name}).`);
} else {
  if (certificates.length >= 3) {
    const summary = certificates.map((item) => `${item.id}: ${item.attributes.name}, serial ${item.attributes.serialNumber}, expires ${item.attributes.expirationDate}`).join('; ');
    throw new Error(`Apple allows at most 3 distribution certificates per team and all 3 slots are in use [${summary}]. Provide IOS_SIGNING_CERTIFICATE_BASE64 and IOS_SIGNING_CERTIFICATE_PASSWORD, or revoke an unused certificate.`);
  }
  const keyFile = path.join(RUNNER_TEMP, 'distribution.key');
  const csrFile = path.join(RUNNER_TEMP, 'distribution.csr');
  const cerFile = path.join(RUNNER_TEMP, 'distribution.cer');
  p12Password = crypto.randomBytes(24).toString('hex');

  run('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', csrFile, '-subj', `/CN=${profileName}/`]);
  fs.chmodSync(keyFile, 0o600);

  certificate = await asc('/certificates', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'certificates',
        attributes: {
          certificateType: 'IOS_DISTRIBUTION',
          csrContent: fs.readFileSync(csrFile, 'utf8'),
        },
      },
    }),
  });

  fs.writeFileSync(cerFile, Buffer.from(certificate.data.attributes.certificateContent, 'base64'));
  run('openssl', ['pkcs12', '-export', '-inkey', keyFile, '-in', cerFile, '-out', p12File, '-passout', `pass:${p12Password}`, '-name', 'Apple Distribution']);
}

const keychain = path.join(RUNNER_TEMP, 'app-store-signing.keychain-db');
run('security', ['create-keychain', '-p', p12Password, keychain]);
run('security', ['set-keychain-settings', '-lut', '21600', keychain]);
run('security', ['unlock-keychain', '-p', p12Password, keychain]);
run('security', ['import', p12File, '-P', p12Password, '-A', '-t', 'cert', '-f', 'pkcs12', '-k', keychain]);
run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-k', p12Password, keychain]);
run('security', ['list-keychains', '-d', 'user', '-s', keychain]);

const profile = await asc('/profiles', {
  method: 'POST',
  body: JSON.stringify({
    data: {
      type: 'profiles',
      attributes: { name: profileName, profileType: 'IOS_APP_STORE' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: bundleResource.id } },
        certificates: { data: [{ type: 'certificates', id: certificate.data.id }] },
      },
    },
  }),
});

if (!process.env.IOS_SIGNING_CERTIFICATE_BASE64) {
  const exportDir = path.join(RUNNER_TEMP, 'signing-p12');
  fs.mkdirSync(exportDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(exportDir, 'certificate.p12'), fs.readFileSync(p12File), { mode: 0o600 });
  fs.writeFileSync(path.join(exportDir, 'password.txt'), p12Password, { mode: 0o600 });
  fs.writeFileSync(path.join(exportDir, 'serial.txt'), certificate.data.attributes.serialNumber, { mode: 0o600 });
}

const profileDir = path.join(os.homedir(), 'Library', 'MobileDevice', 'Provisioning Profiles');
fs.mkdirSync(profileDir, { recursive: true });
const profilePlist = path.join(RUNNER_TEMP, 'profile.plist');
const mobileprovision = path.join(profileDir, `${profile.data.attributes.uuid}.mobileprovision`);
fs.writeFileSync(mobileprovision, Buffer.from(profile.data.attributes.profileContent, 'base64'));
run('security', ['cms', '-D', '-i', mobileprovision], { stdio: ['ignore', fs.openSync(profilePlist, 'w'), 'inherit'] });
const profileUuid = run('/usr/libexec/PlistBuddy', ['-c', 'Print :UUID', profilePlist]);
const resolvedName = run('/usr/libexec/PlistBuddy', ['-c', 'Print :Name', profilePlist]);
if (profileUuid !== profile.data.attributes.uuid) throw new Error('Provisioning profile UUID mismatch.');

const altoolKeyDir = path.join(os.homedir(), '.appstoreconnect', 'private_keys');
fs.mkdirSync(altoolKeyDir, { recursive: true });
const altoolKeyPath = path.join(altoolKeyDir, `AuthKey_${ASC_KEY_ID}.p8`);
fs.copyFileSync(ASC_KEY_PATH, altoolKeyPath);
fs.chmodSync(altoolKeyPath, 0o600);

fs.appendFileSync(GITHUB_ENV, [
  `IOS_PROFILE_NAME=${resolvedName}`,
  `IOS_PROFILE_UUID=${profileUuid}`,
  `IOS_KEYCHAIN_PATH=${keychain}`,
  `IOS_KEYCHAIN_PASSWORD=${p12Password}`,
  '',
].join('\n'));
console.log(`Provisioned ${resolvedName} (${profileUuid}) with certificate ${certificate.data.id}.`);
