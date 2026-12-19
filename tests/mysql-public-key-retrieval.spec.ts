import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { Env } from '../src/env';
import { isMySQLPublicKeyRetrievalEnabled } from '../src/database/mysql-public-key-retrieval';
import { restoreProcessEnv } from './environment';

const originalEnv = { ...process.env };

afterEach(() => restoreProcessEnv(originalEnv));

describe('MySQL public key retrieval', () => {
    it('is enabled in tests and can be opted into by apps', () => {
        delete process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL;
        assert.equal(isMySQLPublicKeyRetrievalEnabled('test'), true);
        assert.equal(isMySQLPublicKeyRetrievalEnabled('production'), false);

        for (const value of ['1', 'true', 'yes']) {
            process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL = value;
            assert.equal(isMySQLPublicKeyRetrievalEnabled('production'), true);
        }

        Env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL = 'false';
        assert.equal(isMySQLPublicKeyRetrievalEnabled('production'), false);
    });
});
