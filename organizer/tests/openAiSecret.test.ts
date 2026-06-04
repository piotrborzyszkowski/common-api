import { resetConfig } from '../src/config';
import { getOpenAiApiKey, resetSecretCache } from '../src/services/openAiSecret';

// These tests exercise the non-AWS resolution paths: the local-dev env
// fallback and the fail-closed behavior when nothing is configured. The
// Secrets Manager path is covered by integration/deploy, not unit tests.

function reload(env: Record<string, string | undefined>): void {
  delete process.env.ORGANIZER_VISION_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ORGANIZER_VISION_API_KEY_SECRET_ID;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfig();
  resetSecretCache();
}

const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
  resetConfig();
  resetSecretCache();
});

describe('getOpenAiApiKey', () => {
  it('returns the local-dev env key when no secret id is configured', async () => {
    reload({ NODE_ENV: 'development', ORGANIZER_VISION_API_KEY: 'sk-local-dev' });
    await expect(getOpenAiApiKey()).resolves.toBe('sk-local-dev');
  });

  it('honors OPENAI_API_KEY as an env fallback', async () => {
    reload({ NODE_ENV: 'development', OPENAI_API_KEY: 'sk-from-openai-var' });
    await expect(getOpenAiApiKey()).resolves.toBe('sk-from-openai-var');
  });

  it('fails closed when neither secret id nor env key is set', async () => {
    reload({ NODE_ENV: 'development' });
    await expect(getOpenAiApiKey()).rejects.toThrow(/No OpenAI API key configured/);
  });
});
