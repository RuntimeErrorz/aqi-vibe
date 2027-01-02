import { bindings, defineConfig, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .env.example, .env.local, dist\aqi_vibe\.dev.vars. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig({
	worker: {
		name: "aqi-vibe",
		compatibilityDate: "2026-12-17",
		entrypoint: "./worker.ts",
		observability: {
			enabled: true,
			traces: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: [
				"/api/*",
				"/data/*",
			],
		},
		triggers: [
			triggers.scheduled({
				schedule: "0-7,30-37 * * * *",
			}),
			triggers.scheduled({
				schedule: "9-18,39-48 * * * *",
			}),
		],
		env: {
			RANKING_KV: bindings.kv({
				id: "c3aefc1ad7514cc291776f5e9f4c1dd4",
			}),
			HISTORY_R2: bindings.r2({
				name: "aqi-vibe-history",
			}),
			ASSETS: bindings.assets(),
		},
	},
});
