import { vi } from "vitest";

export class MemoryCredentialStore {
  readonly values = new Map<string, string>();

  async get(key: string) { return this.getSync(key); }
  async set(key: string, value: string) { this.setSync(key, value); }
  async delete(key: string) { this.deleteSync(key); }
  getSync(key: string) { return this.values.get(key) ?? null; }
  setSync(key: string, value: string) { this.values.set(key, value); }
  deleteSync(key: string) { this.values.delete(key); }
}

export function accountStoreOptions(vault: object) {
  return { credentialStore: new MemoryCredentialStore(), getAccountVault: () => vault as never, getAccountUserId: () => "owner" };
}

export function createVaultMock(syncStatus: "ready" | null = null) {
  return {
    list: vi.fn(async () => ({ ok: true, value: [] })),
    get: vi.fn(async () => ({ ok: true, value: null })),
    set: vi.fn(async () => ({ ok: true, value: null })),
    remove: vi.fn(async () => ({ ok: true, value: null })),
    sync: vi.fn(async () => ({ ok: true, value: syncStatus })),
  };
}
