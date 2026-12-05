import test from 'node:test';
import assert from 'node:assert/strict';
import { findPortConflict } from '../electron/core/port-conflict.js';

test('识别 Spring、Node 和中文占用诊断，并保留明确端口', () => {
  for (const text of [
    'Web server failed to start. Port 8553 was already in use.',
    'Port 8553\nwas already\nin use.',
    '\u001b[31mPort 8553 was already in use.\u001b[0m',
    'listen EADDRINUSE: address already in use :::8553',
    'listen EADDRINUSE: address already in use [::1]:8553',
    'listen EADDRINUSE: address already in use 0.0.0.0:8553',
    "code: 'EADDRINUSE',\naddress: '::',\nport: 8553",
    '端口 8553 已被占用，未执行启动。',
  ]) {
    assert.deepEqual(findPortConflict(text), { port: 8553 }, text);
  }
});

test('冲突诊断优先采用最后明确端口，未知或非法端口不猜测数字', () => {
  assert.deepEqual(
    findPortConflict('Port 5175 is already in use.\nPort 8553 was already in use.'),
    { port: 8553 },
  );
  for (const text of [
    'EADDRINUSE',
    'bind: address already in use',
    '端口已被占用，请修改 .env 中的 PORT。',
    'Port 99999 was already in use.',
  ]) {
    assert.deepEqual(findPortConflict(text), { port: null }, text);
  }
});

test('正常前后端监听、未占用说明和其他失败不会误报端口冲突', () => {
  for (const text of [
    '',
    'VITE ready at http://localhost:5175/\nTomcat started on port(s): 8553 (http)',
    '端口 8553 未被占用',
    '端口 5175 未发现监听进程',
    'APPLICATION FAILED TO START: datasource authentication failed',
    'Process exited with code 1',
  ]) {
    assert.equal(findPortConflict(text), null, text);
  }
});
