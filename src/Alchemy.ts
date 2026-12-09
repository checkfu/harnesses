import { resolveSource } from "@alchemy.run/cloudflare/Workers"
import type {
	SourceContext,
	WorkerProps,
	WorkerSourceModule,
} from "@alchemy.run/cloudflare/Workers"
import { harnessWorkerdPlugins } from "./Workerd.ts"
import * as Effect from "effect/Effect"

export { makeNativeContainer } from "./Harness/Native/NativeContainer.ts"

const withTransport = <Context extends SourceContext>(context: Context): Context => {
	const options: WorkerProps["build"] = context.extraOptions
	return {
		...context,
		extraOptions: {
			...options,
			input: {
				...options?.input,
				plugins: [...harnessWorkerdPlugins, options?.input?.plugins],
			},
		},
	}
}

// Load this from a WorkerSourceModule in Alchemy's local build sidecar so
// the module's executable plugin stays out of the serialized resource props.
export const harnessWorkerSource = (main: string): WorkerSourceModule => ({
	make: () =>
		Effect.map(resolveSource({ main }), (source) => ({
			...source,
			build: (context) => source.build(withTransport(context)),
			hash: (context, previous) => source.hash(withTransport(context), previous),
			dev: (context) => source.dev(withTransport(context)),
		})),
})
