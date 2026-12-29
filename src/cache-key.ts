import { createHash } from "node:crypto";

import { ENTRY_VERSION } from "./cache-entry";
import type { Client } from "./clients";

/** Environment variables that select an account, a credential, or an
 * endpoint. Values are hashed, never stored. */
const ACCOUNT_VARIABLE = /(^HOME$|_HOME$|_CONFIG_DIR$|TOKEN|API_KEY|SECRET|CREDENTIAL|_PROFILE$|_ACCOUNT$|_ORG_ID$|_ORGANIZATION$|_PROJECT_ID$|_PROJECT$|_BASE_URL$|_API_BASE$|_ENDPOINT$|_REGION$|_HOST$|_URL$|COOKIE|_SETTINGS_PATH$|_DATA_DIR$|^CLINE_DIR$|^CLAUDE_CODE_USE_|^CODEXBAR_)/i;

/** The variables of each client's provider, by the start of their name. Used
 * only to leave out the ones that belong to other clients: a variable that
 * nobody claims counts for everyone, since a missing name would let two
 * accounts share a reading. Null: no provider is read. */
const CLIENT_VARIABLES: Readonly<Record<Client, string | null>> = {
  agy: "ANTIGRAVITY_|AGY_|GEMINI_|GOOGLE_",
  aider: null,
  // Claude Code reads AWS_ for Bedrock, and GOOGLE_ and CLOUD_ML_ for Vertex.
  claude: "ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|CLOUD_ML_",
  cline: "CLINE_|CLINEPASS_",
  codex: "CODEX_|OPENAI_|AZURE_OPENAI_",
  copilot: "COPILOT_|GITHUB_|GH_",
  cursor: "CURSOR_",
  droid: "FACTORY_",
  goose: null,
  gemini: "GEMINI_|GOOGLE_",
  kimi: "KIMI_",
  opencode: "OPENCODE_",
  openhands: null,
  pi: null,
  qwen: "QWEN_|ALIBABA_|DASHSCOPE_|BAILIAN_|MODELSTUDIO_",
  zai: "Z_AI_|ZAI_|GLM_|BIGMODEL_|ZHIPU",
};
const CLAIMED = new RegExp(`^(${Object.values(CLIENT_VARIABLES).filter((names) => names !== null).join("|")})`, "i");

/** Names of the calling session, not of an account. Claude Code gives every
 * session its own token, and in the key it gave every session a cache of its
 * own. PATH is not an account variable either: it selects a provider's CLI. */
const SESSION_VARIABLE = /^(CLAUDE_CODE_(?!OAUTH_TOKEN$|USE_)|AGENTSTAT_)/i;

function selectsAccount(client: Client, name: string): boolean {
  const own = CLIENT_VARIABLES[client];
  if (!ACCOUNT_VARIABLE.test(name) || SESSION_VARIABLE.test(name)) return false;
  if (own === null) return /^(HOME$|XDG_|CODEXBAR_)/i.test(name);
  return !CLAIMED.test(name) || new RegExp(`^(${own})`, "i").test(name);
}

export function cacheKey(
  client: Client,
  executable: string,
  environment: Record<string, string>,
): string {
  const account = Object.keys(environment)
    .filter((name) => selectsAccount(client, name))
    .sort()
    .map((name) => [name, environment[name]]);
  const digest = createHash("sha256")
    .update(JSON.stringify([ENTRY_VERSION, client, executable, account]))
    .digest("hex")
    .slice(0, 32);
  return `${client}-${digest}`;
}
