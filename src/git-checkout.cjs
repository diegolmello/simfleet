const path = require("node:path");
const { execFileSync } = require("node:child_process");

const GIT_OVERRIDE_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"];

// Git hooks export these, and they would point -C lookups at the hook's repo.
function environmentWithoutGitOverrides() {
  const environment = { ...process.env };
  for (const variable of GIT_OVERRIDE_VARIABLES) delete environment[variable];
  return environment;
}

function mainCheckoutFor(directory) {
  try {
    const commonDirectory = execFileSync(
      "git",
      ["-C", path.resolve(directory), "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: environmentWithoutGitOverrides() }
    ).trim();
    return path.basename(commonDirectory) === ".git" ? path.dirname(commonDirectory) : null;
  } catch {
    return null;
  }
}

module.exports = { environmentWithoutGitOverrides, mainCheckoutFor };
