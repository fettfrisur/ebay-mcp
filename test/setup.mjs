// Tests run on Node; the deployment uses workerd's real `cloudflare:workers` module.
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return next('data:text/javascript,export class WorkerEntrypoint {}', context);
  return next(specifier, context);
}`));
