/** Surface only the library's swallowed app-state sync error, never raw patches,
 * message payloads, key objects, headers or general debug logging. */
export function helpfulStateLogger(base: any): any {
  const wrapped = Object.create(base);
  wrapped.warn = (details: any, message: unknown, ...rest: unknown[]) => {
    if (message === 'app-state page failed') {
      const err = details?.err;
      const safe = String(err?.message ?? '').split(/[\n{]/)[0]
        .replace(/https?:\/\/\S+/g, '[url]').replace(/[A-Za-z0-9+/_=-]{16,}/g, '[opaque]').replace(/\d{5,}/g, '[id]').slice(0, 200);
      console.warn(JSON.stringify({ event: 'helpful_app_state_sync_failed', collection: details?.name,
        attempts: details?.attempts, version: Number.isSafeInteger(details?.version) ? details.version : undefined, errorClass: err?.name, libraryStatus: err?.output?.statusCode,
        missingKey: err?.data?.isMissingKey === true, detail: safe }));
      return;
    }
    return base.warn(details, message, ...rest);
  };
  wrapped.child = (...args: unknown[]) => helpfulStateLogger(base.child(...args));
  return wrapped;
}
