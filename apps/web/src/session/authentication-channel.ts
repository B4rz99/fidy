export const authenticationChannelName = "fidy:authentication-lifetime";

export const authenticationEndedEvent = "fidy:authentication-ended";

export const providerReturnChannelName = "fidy:provider-return";

export const providerReturnMessage = "returned";

export const announceProviderReturn = (): void => {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(providerReturnChannelName);
  channel.postMessage(providerReturnMessage);
  channel.close();
};
