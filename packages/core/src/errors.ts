export type ErrorCode =
  | "SKILL_EXISTS"
  | "SKILL_NOT_FOUND_AT_PATH"
  | "MISSING_SKILL_MD"
  | "INVALID_SKILL_NAME"
  | "SKILL_NAME_MISMATCH"
  | "MANIFEST_CORRUPT"
  | "UNSUPPORTED_MANIFEST_VERSION"
  | "LOCK_TIMEOUT"
  | "UNKNOWN_AGENT"
  | "SKILL_NOT_IN_HUB"
  | "NOTHING_TO_IMPORT"
  | "NO_SKILL_MATCHES"
  | "LIBRARY_NOT_FOUND"
  | "LIBRARY_AMBIGUOUS"
  | "INVALID_AGENT_ID"
  | "AGENT_EXISTS"
  | "AGENT_NOT_IN_CONFIG"
  | "AGENT_IN_USE"
  | "STATE_CORRUPT"
  | "UNSUPPORTED_STATE_VERSION"
  | "CONFIG_INVALID"
  | "IMPORT_PENDING"
  | "NO_PENDING_IMPORT"
  | "MERGE_UNRESOLVED"
  | "IMPORT_SOURCE_CHANGED"
  | "SKILLS_JSON_INVALID"
  | "REMOTE_INVALID"
  | "REMOTE_FETCH_FAILED"
  | "HUB_LOOKS_EMPTY"
  | "FOLDER_NOT_AVAILABLE"
  | "LIBRARY_ON_NETWORK";

/** Every failure core reports to callers. Callers map it to output and exit codes. */
export class SkillsymError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "SkillsymError";
    this.code = code;
    this.details = details;
  }
}
