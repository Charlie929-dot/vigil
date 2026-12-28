import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureServerIdentity,
  signGoalExpectationCredential,
  verifyGoalExpectationCredentialToken,
} from './crypto.mjs';
import { GOAL_ALLOWANCE_TOKEN_MAX_LENGTH } from './limits.js';
import { verifyGoalExpectationCredentialWeb } from '../src/engine/crypto';

const identity = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-')));

describe('goal expectation credential token', () => {
  it('round-trips multiple apps and domains with a child goalId containing a colon', async () => {
    const credential = signGoalExpectationCredential(identity, {
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['Code.exe', 'code', 'obsidian'],
      domains: ['https://www.MOOC.example/a', 'docs.example'],
    });
    expect(credential).toMatchObject({
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['code', 'obsidian'],
      domains: ['docs.example', 'mooc.example'],
    });
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
    const web = await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, credential.token);
    expect(web).toMatchObject({ id: credential.id, apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] });
  });

  it('rejects tampering, wrong key, malformed payloads, and oversized tokens', async () => {
    const credential = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] });
    const tampered = credential.token.replace('goal1:', 'goal1:x');
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, tampered).ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'goal1:notbase64:sig').ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'x'.repeat(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH + 1)).ok).toBe(false);
    const other = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-other-')));
    expect(verifyGoalExpectationCredentialToken(other.publicKeyPem, credential.token).ok).toBe(false);
    expect(await verifyGoalExpectationCredentialWeb(other.publicKeyPem, credential.token)).toBeNull();
    expect(await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, 'goal1:abc:def')).toBeNull();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['chrome'], domains: [] })).toThrow();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: [], domains: [] })).toThrow();
  });

  it('fits 16 max-length domains and 16 max-length apps under the token limit', () => {
    const domain = (i) => `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(59)}${String(i).padStart(2, '0')}`;
    expect(domain(0).length).toBe(253);
    const credential = signGoalExpectationCredential(identity, {
      goalId: 'g-max',
      apps: Array.from({ length: 16 }, (_, i) => `${'p'.repeat(124)}${String(i).padStart(4, '0')}`),
      domains: Array.from({ length: 16 }, (_, i) => domain(i)),
    });
    expect(credential.apps.every((app) => app.length === 128)).toBe(true);
    expect(credential.domains.every((item) => item.length === 253)).toBe(true);
    expect(credential.token.length).toBeLessThanOrEqual(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
  });
});
