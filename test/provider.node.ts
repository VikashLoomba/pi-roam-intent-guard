import { BACKGROUND_CONTEXT as context, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { caseServer, owner, testModelProvider } from "@earendil-works/pi-roam/v1/testing";

export async function addClassifier(workspace: WorkspaceId) {
	const server = caseServer();
	return testModelProvider(server, { workspace, by: await owner(server, context) }, context);
}
