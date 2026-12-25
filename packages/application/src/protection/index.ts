import {
  ACCESS_SECRET_CONTEXT,
  AUTH_PROTOCOL_VERSION,
  KDF_VERSION,
  MASTER_PASSWORD_PBKDF2_ITERATIONS,
  SRP_USERNAME,
} from "@ygdria/contracts";
import { ConflictError } from "@ygdria/domain";
import type { AccessStore } from "../ports/index.js";

type Credentials = { accessSalt: string; srpSalt: string; verifier: string };
type Configuration = { salt: string; verifier: string; timeoutMs?: number; auth?: Credentials };
type Replacement = { id: string; contentCiphertext: string; expectedVersion: number };

export function protection(store: AccessStore) {
  function configure({ salt, verifier, timeoutMs, auth }: Configuration, time: number) {
    store.write("protected_session_salt", salt, time);
    store.write("protected_session_verifier", verifier, time);
    if (timeoutMs !== undefined)
      store.write("protected_session_timeout_ms", String(timeoutMs), time);
    if (!auth) return;
    store.write("auth_access_salt", auth.accessSalt, time);
    store.write("auth_srp_salt", auth.srpSalt, time);
    store.write("auth_srp_verifier", auth.verifier, time);
    store.write("auth_protocol_version", AUTH_PROTOCOL_VERSION, time);
    store.write("auth_kdf_version", KDF_VERSION, time);
    store.write("auth_pbkdf2_iterations", String(MASTER_PASSWORD_PBKDF2_ITERATIONS), time);
  }

  return {
    probe: store.probe,
    initialized: store.initialized,
    read: store.read,
    initialize(config: Configuration, time: number) {
      store.run(() => {
        if (store.initialized()) throw new ConflictError("Master password is already configured");
        configure(config, time);
        store.write("auth_access_secret_context", ACCESS_SECRET_CONTEXT, time);
        store.write("auth_srp_username", SRP_USERNAME, time);
        store.remove("server_access_password_salt");
        store.remove("server_access_password_hash");
      });
    },
    setup: (config: Configuration, time: number) => store.run(() => configure(config, time)),
    setTimeout: (value: number, time: number) =>
      store.write("protected_session_timeout_ms", String(value), time),
    clear() {
      store.run(() => {
        for (const key of ["salt", "verifier", "timeout_ms"])
          store.remove("protected_session_" + key);
      });
    },
    changePassword(config: Configuration, notes: Replacement[], time: number) {
      store.run(() => {
        const ids = new Set(notes.map((note) => note.id));
        const current = store.protectedIds();
        if (
          current.length !== notes.length ||
          ids.size !== notes.length ||
          current.some((id) => !ids.has(id))
        )
          throw new ConflictError(
            "Protected notes changed elsewhere; unlock again before changing the password.",
          );
        for (const note of notes) {
          if (!store.replaceCiphertext(note.id, note.expectedVersion, note.contentCiphertext, time))
            throw new ConflictError(
              "Protected note changed elsewhere; unlock again before changing the password.",
            );
        }
        configure(config, time);
      });
    },
  };
}

export type Protection = ReturnType<typeof protection>;
