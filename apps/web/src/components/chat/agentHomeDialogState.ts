import { createThreadDialog } from "./threadOverlayRetention";

export const agentHomeDialog = createThreadDialog("agent-home:dialog-thread");
export const openAgentHomeDialog = agentHomeDialog.open;
