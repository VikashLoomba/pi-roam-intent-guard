import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { PolicyIcon, plugin, thingPage } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { Guard } from "./contract.ts";
import { messages } from "./messages.ts";
import { MonitorPane } from "./panel.tsx";
import { GuardSettings, MakeGuard, READ } from "./settings.tsx";

const pane = plugin("intentguard.roam").sidePart<undefined>("decisions");

export default defineFacet((_host, self) => {
	thingPage(self, Guard, {
		title: messages.message("title"),
		icon: PolicyIcon,
		views: [],
		configuration: true,
		make: { component: MakeGuard },
		settings: { component: GuardSettings, read: READ },
		hiddenLine: messages.message("hidden"),
	});
	self.contribute(SessionParts, [
		sidePart({ token: pane, title: messages.message("title"), icon: PolicyIcon, component: MonitorPane }),
	]);
	self.contribute(Translations, messages.translations);
});
