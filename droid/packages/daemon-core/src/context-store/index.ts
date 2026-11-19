/**
 * Shared folders on this computer: the Context API Factory runs as a cloud
 * server, served by `droid daemon` from one SQLite file instead.
 */
export { ContextStore, ContextStoreError } from './store';
export { handleContextRequest } from './routes';
