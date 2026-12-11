// The only module that writes to the console, so every log line goes through one place.
type LogArguments = readonly [message: string, detail?: object]

export const logInfo = (...args: LogArguments): void => console.info(...args)

export const logWarning = (...args: LogArguments): void => console.warn(...args)
