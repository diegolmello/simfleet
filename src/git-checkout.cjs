const path = require("node:path");
const { execFileSync } = require("node:child_process");

const GIT_OVERRIDE_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"];
const mainCheckouts = new Map();

// Git hooks export these, and they would point -C lookups at the hook's repo.
function environmentWithoutGitOverrides() {
  const environment = { ...process.env };
  for (const variable of GIT_OVERRIDE_VARIABLES) delete environment[variable];
  return environment;
}

function readMainCheckout(directory) {
  try {
    const commonDirectory = execFileSync(
      "git",
      ["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: environmentWithoutGitOverrides() }
    ).trim();
    return path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : null;
  } catch {
    return null;
  }
}

function mainCheckoutFor(directory) {
  const resolved = path.resolve(directory);
  const known = mainCheckouts.get(resolved);
  if (known) return known;
  const main = readMainCheckout(resolved);
  if (main) mainCheckouts.set(resolved, main);
  return main;
}

module.exports = { environmentWithoutGitOverrides, mainCheckoutFor };
