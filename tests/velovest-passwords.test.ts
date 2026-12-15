import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import puppeteer from 'puppeteer-core';
import request from 'supertest';
import { createFramework, createState, hashPassword } from 'utarus';
import { useTestDatabase } from './helpers/database.js';
import { buildInvageApp } from '../src/webapp/server.js';
import { buildFrameworkAgentList } from '../src/agents/framework-agents.js';
import { HOST_AGENT_ID } from '../src/agents/roster.js';
import { managementRepository } from '../src/management/repository.js';
import { signupSubmissions } from '../src/signup/submissions.js';
import * as mail from '../src/signup/notification.js';
import { messages } from '../webui/settings/security/rules.js';

vi.hoisted(() => {
  vi.stubEnv('UTARUS_AGENT_NAME', 'Velovest');
  vi.stubEnv('INVAGE_PRODUCT_PROFILE', 'consultant');
  vi.stubEnv('UTARUS_ACCOUNTS_MODE', 'local');
  vi.stubEnv('UTARUS_DYNAMIC_WORKFLOWS', 'true');
  vi.stubEnv('WEB_ONLY', 'true');
  vi.stubEnv('INVAGE_SIGNUP_SMTP_HOST', '');
  vi.stubEnv('WEBAPP_ADMIN_CREDENTIALS', '');
  const baseUrl = 'http://127.0.0.1:0/v1';
  vi.stubEnv('DEEPSEEK_API_KEY', 'isolated-fixture');
  vi.stubEnv('KIMI_API_KEY', 'isolated-fixture');
  vi.stubEnv('UTARUS_LLM_BASE_URL', baseUrl);
  vi.stubEnv('UTARUS_LLM_PROFILES', JSON.stringify({
    daily: { provider: 'deepseek', model: 'deepseek-v4-flash', baseUrl },
    vision: { provider: 'kimi', model: 'k3', baseUrl },
    heavy: { provider: 'kimi', model: 'k3', baseUrl },
  }));
  vi.stubEnv('UTARUS_LLM_ROUTING', JSON.stringify({ default: 'daily', has_images: 'vision', utility: 'daily', heavy: 'heavy' }));
});

const { runtime, databaseUrl } = await useTestDatabase();
vi.stubEnv('UTARUS_DATABASE_URL', databaseUrl);
vi.stubEnv('UTARUS_DATABASE_SSL_MODE', 'disable');
vi.stubEnv('UTARUS_DATABASE_POOL_MAX', '2');
const management = managementRepository();
const { pool } = signupSubmissions();
const directory = await mkdtemp(join(tmpdir(), 'velovest-passwords-'));
const emails: { to: { address: string }; text: string }[] = [];
const secrets: string[] = [];
const logs: string[] = [];
let framework: Awaited<ReturnType<typeof createFramework>>;
let app: ReturnType<typeof buildInvageApp>;
let server: ReturnType<typeof createServer>;
let origin: string;
const changePath = '/api/onboard/profile/password';
const requestPath = '/api/onboard/password/request';
const resetPath = '/api/onboard/password/reset';

beforeAll(async () => {
  await management.pool.query(await readFile('src/management/schema.sql', 'utf8'));
  await pool.query(await readFile('src/signup/schema.sql', 'utf8'));
  vi.spyOn(mail, 'signupSmtp').mockImplementation(() => ({
    from: { name: 'Fixture', address: 'fixture@example.invalid' },
    transport: {
      async sendMail(message: typeof emails[number]) {
        emails.push(message);
        return { accepted: [message.to.address], rejected: [] };
      }, close() {},
    },
  } as never));
  framework = await createFramework({
    database: runtime, startTaskScheduler: false, startLifecycleMailScheduler: false, startWorkflowRuntime: false,
    defaultAgentId: HOST_AGENT_ID, agents: buildFrameworkAgentList(),
  });
  app = buildInvageApp(framework);
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert], {stdio:'ignore'});
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, app);
  // DevTools' navigation URL includes the local fragment. Check the actual
  // request target and referrer reaching the HTTPS server instead.
  server.prependListener('request', req => logs.push(req.url ?? '', req.headers.referer ?? ''));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
  vi.stubEnv('UTARUS_PUBLIC_BASE_URL', origin);
  for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => { logs.push(JSON.stringify(args), String(args)); });
  }
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await framework?.stop();
  await Promise.all([management.pool.end(), pool.end()]);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
  expect(logs.some(line => secrets.some(value => line.includes(value)))).toBe(false);
});

async function fixture() {
  const id = randomUUID(), email = id + '@example.invalid';
  const password = randomUUID(), next = randomUUID(), final = randomUUID();
  secrets.push(password, next, final);
  await createState({
    user: { id, created_at: new Date().toISOString().slice(0, 10), auth_token: randomUUID(),
      password_hash: await hashPassword(password) },
    profile: { display_name: 'Local investor', contact_email: email, language: 'en' }, log: [],
  });
  const login = (value: string) => request(app).post('/api/onboard/login').send({identifier:email,password:value});
  return { id, email, password, next, final, login };
}

function post(path: string, cookie?: string) {
  const req = request(app).post(path).set('Host', new URL(origin).host).set('Origin', origin)
    .set('Sec-Fetch-Site','same-origin').type('json');
  if (cookie) req.set('Cookie', cookie);
  return req;
}
const payload = (value: string) => ({ new_password: value, confirm_password: value });
const session = (cookie: string) => request(app).get('/api/chat/agent').set('Cookie',cookie);
const requestMail = (email: string) => post(requestPath).send({email}).expect(200, {ok:true});
async function link(email: string, number = 1) {
  const mailForUser = () => emails.filter(m => m.to.address === email);
  await vi.waitFor(() => expect(mailForUser().length).toBe(number));
  const url = new URL(mailForUser()[number - 1].text.split('\n')[2]);
  expect(url.origin).toBe(origin);
  expect(url.pathname).toBe('/login/reset');
  expect(url.search).toBe('');
  expect(url.hash.length).toBeGreaterThan(1);
  secrets.push(url.hash.slice(1));
  return url;
}

it('checks the current password and browser session before replacing a credential', async () => {
  const {id, email, password, next, final, login} = await fixture();
  const auth = await login(password).expect(200);
  const cookie = auth.headers['set-cookie'][0].split(';')[0];
  const change = () => post(changePath, cookie);
  const valid = {current_password:password, ...payload(next)};
  await post(changePath).send(valid).expect(401);
  await change().unset('Origin').send(valid).expect(403);
  await change().set('Origin','https://other.invalid').send(valid).expect(403);
  await change().set('Sec-Fetch-Site','cross-site').send(valid).expect(403);
  await change().type('text').send(JSON.stringify(valid)).expect(415);
  await change().send('{"bad":"' + password).expect(400, {error:'failed'});
  await change().send({new_password:next}).expect(400, {error:'failed'});
  await change().send({...valid, current_password:final}).expect(400,{error:'failed'});
  await change().send({...valid, ...payload('short')}).expect(400,{error:'short'});
  await change().send({...valid, confirm_password:final}).expect(400,{error:'mismatch'});
  await change().send({...valid, ...payload(password)}).expect(400,{error:'same'});
  await login(password).expect(200);
  await requestMail(email);
  const token = (await link(email)).hash.slice(1);
  await change().send(valid).expect(200, {ok:true}).expect('Cache-Control','private, no-store');
  await session(cookie).expect(200);
  await login(password).expect(401);
  await login(next).expect(200);
  await post(resetPath).send({token, ...payload(final)}).expect(400,{error:'invalid'});
  const snapshot = await runtime.users.readById(id);
  expect(snapshot.state.log.at(-1)?.action).toBe('password_changed');
  logs.push(JSON.stringify(snapshot.state.log));
});

it('sends indistinguishable confirmations, enforces the per-address cooldown and rejects expired or raced links', async () => {
  const { id, email, password, next, login } = await fixture();
  const unknown = randomUUID() + '@example.invalid';
  const result = await requestMail(unknown);
  expect(result.headers['cache-control']).toBe('private, no-store');
  await Promise.all([requestMail(email), requestMail(email.toUpperCase()), requestMail(' ' + email + ' ')]);
  const expired = (await link(email)).hash.slice(1);
  const stored = await pool.query('SELECT *, extract(epoch FROM (expires_at - requested_at)) AS seconds FROM velovest_signup.password_resets WHERE user_id=$1', [id]);
  expect(stored.rowCount).toBe(1);
  expect(JSON.stringify(stored.rows).includes(expired)).toBe(false);
  expect(Number(stored.rows[0].seconds)).toBe(30 * 60);
  await pool.query("UPDATE velovest_signup.password_resets SET requested_at=now()-interval '31 minutes', expires_at=now()-interval '1 minute' WHERE user_id=$1",[id]);
  const reset = (token:string, value=next) => post(resetPath).send({token, ...payload(value)});
  await reset(expired).expect(400,{error:'invalid'});
  await login(password).expect(200);
  await requestMail(email);
  const token = (await link(email, 2)).hash.slice(1);
  await reset(token,'short').expect(400,{error:'short'});
  await reset(token,password).expect(400,{error:'same'});
  await post(resetPath).send({token,new_password:next,confirm_password:password}).expect(400,{error:'mismatch'});
  const responses = await Promise.all([reset(token), reset(token)]);
  expect(responses.map(r => r.status).sort()).toEqual([200,400]);
  await reset(token).expect(400,{error:'invalid'});
  await login(password).expect(401);
  await login(next).expect(200);
  expect(emails.some(m => m.to.address === unknown)).toBe(false);
  expect(emails.filter(m => m.to.address === email).length).toBe(2);
});

it('changes a password from Settings and completes recovery from the signed-out login page over HTTPS', async () => {
  const { email, password, next, final, login } = await fixture();
  const browser = await puppeteer.launch({
    executablePath: process.env.TEST_CHROMIUM_PATH ?? '/usr/bin/chromium', acceptInsecureCerts: true, headless: true,
    defaultViewport:{width:1280,height:900},
    args:['--no-sandbox','--disable-dev-shm-usage','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    page.on('console', entry => logs.push('browser ' + entry.text()));
    const signIn = async (value: string) => {
      await page.waitForSelector('#utarus-login-password:not([hidden]) #identifier', {visible:true});
      await page.type('#identifier', email);
      await page.type('#password', value);
      const done = page.waitForResponse(r => r.url() === origin + '/api/onboard/login');
      await page.click('#utarus-login-password button[type=submit]');
      expect((await done).status()).toBe(200);
    };
    await page.goto(origin + '/login?return=/settings/premarket-options');
    await signIn(password);
    const rail = 'nav[aria-label="Settings sections"] button';
    await page.waitForSelector(rail);
    const sections = await page.$$(rail);
    const titles = await Promise.all(sections.map(s => s.evaluate(b => b.innerText.split('\n')[0])));
    expect(titles.slice(-2)).toEqual(['Premarket options','Security']);
    await sections.at(-1)!.click();
    const frame = await (await page.waitForSelector('iframe[src*="/settings/security/"]'))!.contentFrame();
    await frame!.waitForSelector('button:enabled');
    const change = async (current: string, value: string, confirm: string, result: string) => {
      await frame!.evaluate(() => document.querySelector('form')!.reset());
      await frame!.type('[name=current_password]',current);
      await frame!.type('[name=new_password]',value);
      await frame!.type('[name=confirm_password]',confirm);
      await frame!.click('button');
      await frame!.waitForFunction(text => document.querySelector('[role=status]')?.textContent === text, {}, result);
    };
    await change(password, 'short', 'short', messages.short);
    await change(password, next, final, messages.mismatch);
    await change(password, password, password, messages.same);
    await change(final, next, next, messages.failed);
    await change(password, next, next, 'Password changed.');
    const status = () => page.evaluate(async () => (await fetch('/api/chat/agent')).status);
    expect(await status()).toBe(200);
    await login(password).expect(401);
    const other = await login(next).expect(200);
    const otherCookie = other.headers['set-cookie'][0].split(';')[0];

    const context = await browser.createBrowserContext();
    const recovery = await context.newPage();
    recovery.setDefaultTimeout(10000);
    recovery.on('console', entry => logs.push('browser ' + entry.text()));
    await recovery.setViewport({width:390, height:844, isMobile:true, hasTouch:true});
    await recovery.goto(origin+'/login');
    await recovery.click('a[href="/login/forgot"]');
    await recovery.waitForSelector('form[data-mode=request] button:enabled',{visible:true});
    await recovery.type('#email',email);
    await recovery.click('form[data-mode=request] button');
    await recovery.waitForFunction(() => document.querySelector('[data-mode=request] [role=status]')?.textContent ===
      'If this email is registered, we’ll send a reset link.');
    const url = await link(email);
    await recovery.goto(url.href);
    await recovery.waitForSelector('form[data-mode=reset] button:enabled',{visible:true});
    expect(logs.includes('/login/reset')).toBe(true);
    expect(recovery.url() === origin+'/login/reset').toBe(true);
    expect(await recovery.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await recovery.type('#new', final);
    await recovery.type('#confirm', final);
    await recovery.click('form[data-mode=reset] button');
    await recovery.waitForFunction(() => document.querySelector('[data-mode=reset] [role=status]')?.textContent ===
      'Password reset. Sign in with your new password.');
    expect(await status()).toBe(401);
    await session(otherCookie).expect(401);
    await login(next).expect(401);
    await login(final).expect(200);
    await recovery.click('a[href="/login"]');
    await recovery.waitForSelector('#identifier', {visible:true});
    await recovery.goto(url.href);
    await recovery.waitForSelector('form[data-mode=reset] button:enabled');
    await recovery.type('#new',next);
    await recovery.type('#confirm',next);
    await recovery.click('form[data-mode=reset] button');
    await recovery.waitForFunction(text => document.querySelector('[data-mode=reset] [role=status]')?.textContent === text,
      {}, messages.invalid);
  } finally { await browser.close(); }
}, 45000);
