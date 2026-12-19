import { Env } from '../env';

export function isMySQLPublicKeyRetrievalEnabled(appEnvironment = Env.APP_ENV): boolean {
    const configured = Env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL?.toLowerCase();
    return appEnvironment === 'test' || configured === '1' || configured === 'true' || configured === 'yes';
}
