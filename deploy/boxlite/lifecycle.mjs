// Install-time outbound access is temporary, including when setup rejects.
export async function withRestrictedOutbound(box, setup) {
  let setupFailed = false;
  let setupError;
  try {
    await box.network.updateOutbound({ mode: "enabled" });
    return await setup();
  } catch (error) {
    setupFailed = true;
    setupError = error;
    throw error;
  } finally {
    try {
      await box.network.updateOutbound({ mode: "enabled", allowNet: ["*.boxlite.ai", "boxlite.ai"] });
    } catch (restoreError) {
      if (setupFailed) {
        throw new AggregateError([setupError, restoreError], "Deployment failed and the outbound policy could not be restored");
      }
      throw restoreError;
    }
  }
}
