function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function isDryRunMode() {
  return isTruthy(process.env.DRY_RUN_MODE);
}

function isSimulationOverrideEnabled() {
  return isTruthy(process.env.ALLOW_SIMULATION_OVERRIDE);
}

function isDebugTokenTransfersEnabled() {
  return isTruthy(process.env.DEBUG_TOKEN_TRANSFERS);
}

module.exports = { isTruthy, isDryRunMode, isSimulationOverrideEnabled, isDebugTokenTransfersEnabled };
