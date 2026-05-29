#!/usr/bin/env node
// Cashu mint quote recovery tool.
//
// Given a BIP39 seed phrase, a mint URL, and a mint quote ID, this script will:
//   - query the mint for the quote's current state
//   - if PAID:    mint proofs deterministically from the seed and print a
//                 cashu token you can import into any wallet
//   - if ISSUED:  run NUT-09 restore against every keyset the mint exposes
//                 to recover proofs that were already minted with this seed
//   - if UNPAID:  report that there's nothing to claim yet
//   - if PENDING: report that the mint hasn't finalized the Lightning payment
//
// Usage:
//   cd /Users/satoshi/cashu-recover
//   npm install
//   node recover.js
//
// The seed phrase you enter is the Cashu mnemonic (Tools -> Cashu Tools ->
// Cashu Mnemonic in ZEUS). For LDK Node wallets this is the same as the wallet
// mnemonic. For LND wallets with v2-bip39 cashu seeds, this is the separate
// 12-word phrase shown in CashuSeed. For v1 legacy cashu seeds (raw bytes
// derived from LND seed[32:64]) this script will not work as-is.
//
// No data is sent anywhere except to the mint URL you specify.

import readline from 'node:readline';
import { writeFileSync } from 'node:fs';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import {
    CashuMint,
    CashuWallet,
    getEncodedTokenV4
} from '@cashu/cashu-ts';

function prompt(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer.trim());
        });
    });
}

async function fetchQuoteState(mintUrl, quoteId) {
    const url = `${mintUrl.replace(/\/$/, '')}/v1/mint/quote/bolt11/${encodeURIComponent(quoteId)}`;
    const res = await fetch(url);
    const body = await res.text();
    if (!res.ok) {
        throw new Error(`Mint ${url} returned HTTP ${res.status}: ${body}`);
    }
    try {
        return JSON.parse(body);
    } catch {
        throw new Error(`Mint returned non-JSON response: ${body}`);
    }
}

async function recoverPaid(wallet, mintUrl, quote, quoteId) {
    const amount = quote.amount;
    if (!amount) {
        throw new Error(
            'Mint did not return an amount for this quote. Cannot mint without knowing the amount.'
        );
    }
    console.log(`Minting ${amount} sat against quote ${quoteId}...`);
    const result = await wallet.mintProofs(amount, quoteId);
    // cashu-ts v2 returns Proof[]; older returns { proofs, keep }. Normalize.
    const proofs = Array.isArray(result) ? result : result.proofs;
    if (!proofs || proofs.length === 0) {
        throw new Error('mintProofs returned no proofs.');
    }
    return proofs;
}

async function recoverIssued(wallet, mint) {
    console.log('Quote already ISSUED. Running NUT-09 restore on every keyset...');
    const keysets = await mint.getKeySets();
    const allKeysets = keysets.keysets || keysets;
    const all = [];
    const BATCH = 100;
    const MAX_BATCHES = 50; // 5000 outputs per keyset

    for (const ks of allKeysets) {
        const keysetId = ks.id || ks.keyset_id || ks;
        console.log(`  scanning keyset ${keysetId} ...`);
        let emptyBatches = 0;
        for (let i = 0; i < MAX_BATCHES; i++) {
            let batch;
            try {
                batch = await wallet.restore(i * BATCH, BATCH, { keysetId });
            } catch (e) {
                console.log(
                    `    keyset ${keysetId} batch ${i}: ${e?.message || e}`
                );
                break;
            }
            const proofs = batch?.proofs || [];
            if (proofs.length === 0) {
                emptyBatches += 1;
                if (emptyBatches >= 3) break; // bail after 3 consecutive empty batches
                continue;
            }
            emptyBatches = 0;
            all.push(...proofs);
            console.log(
                `    keyset ${keysetId} batch ${i}: recovered ${proofs.length} proof(s) (running total ${all.length})`
            );
        }
    }
    return all;
}

async function main() {
    console.log('---- Cashu mint quote recovery ----\n');

    const mnemonic = await prompt('Cashu seed phrase (12 or 24 words): ');
    if (!validateMnemonic(mnemonic, wordlist)) {
        throw new Error('Not a valid BIP39 mnemonic.');
    }

    const mintUrl = await prompt(
        'Mint URL (e.g. https://mint.minibits.cash/Bitcoin): '
    );
    if (!/^https?:\/\//.test(mintUrl)) {
        throw new Error('Mint URL must start with http(s)://');
    }

    const quoteId = await prompt('Mint quote ID: ');
    if (!quoteId) {
        throw new Error('Quote ID is required.');
    }

    const seed = mnemonicToSeedSync(mnemonic);

    console.log(`\nChecking quote state at ${mintUrl}...`);
    const quote = await fetchQuoteState(mintUrl, quoteId);
    console.log(`Mint reports:\n${JSON.stringify(quote, null, 2)}\n`);

    const state = String(quote.state || '').toUpperCase();

    const mint = new CashuMint(mintUrl);
    const wallet = new CashuWallet(mint, { bip39seed: seed, unit: 'sat' });
    await wallet.loadMint();

    let proofs = [];
    if (state === 'PAID') {
        proofs = await recoverPaid(wallet, mintUrl, quote, quoteId);
    } else if (state === 'ISSUED') {
        proofs = await recoverIssued(wallet, mint);
        if (proofs.length === 0) {
            console.error(
                'Restore found 0 proofs. Either the seed does not match the seed used when minting, or the mint has rotated keysets and dropped the old one.'
            );
            process.exit(1);
        }
    } else if (state === 'UNPAID') {
        console.error(
            'Quote is UNPAID. The mint has not received a Lightning payment for it.'
        );
        process.exit(1);
    } else if (state === 'PENDING') {
        console.error(
            'Quote is PENDING. The mint is still waiting for the Lightning payment to settle. Try again later.'
        );
        process.exit(1);
    } else {
        console.error(`Unrecognized quote state: ${quote.state}`);
        process.exit(1);
    }

    const total = proofs.reduce((sum, p) => sum + p.amount, 0);
    const token = getEncodedTokenV4({ mint: mintUrl, proofs });

    const proofsPath = `/Users/satoshi/cashu-recover/proofs-${Date.now()}.json`;
    writeFileSync(
        proofsPath,
        JSON.stringify({ mint: mintUrl, quoteId, proofs }, null, 2)
    );

    console.log(`\nRecovered ${total} sat in ${proofs.length} proof(s).`);
    console.log(`Raw proofs saved to ${proofsPath}`);
    console.log('\nImport this token into any Cashu wallet:\n');
    console.log(token);
    console.log('');
}

main().catch((e) => {
    console.error('\nRecovery failed:', e?.message || e);
    process.exit(1);
});
