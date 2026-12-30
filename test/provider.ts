import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";

export function server() {
	return { options: { plugins: [TEST_MODEL_PROVIDER] } };
}
