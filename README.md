# psffpp

PSFFPP = [Permissionless Software Foundation](https://psfoundation.info) [File Pinning Protocol](https://psffpp.com).

This is an npm library for node.js. It implements the [PS010 specification for the PSF File Pinning Protocol](https://github.com/Permissionless-Software-Foundation/specifications/blob/master/ps010-file-pinning-protocol.md). Version 2 of the protocol (PS010 v2.0.0) pays for pins in BCH satoshis; the PSF-token burn path of v1 is retired. The main consumers of this library is:

- [ipfs-file-pin-service](https://github.com/Permissionless-Software-Foundation/ipfs-file-pin-service) uses it to verify Pin Claims before pinning the files.
- [psf-bch-wallet](https://github.com/Permissionless-Software-Foundation/psf-bch-wallet) is a command-line UI that uses this library to add files to the network.

## Instancing Library
This library depends on the [minimal-slp-wallet](https://www.npmjs.com/package/minimal-slp-wallet) and [psf-multisig-approval](https://www.npmjs.com/package/psf-multisig-approval) libraries. An instance of minimal-slp-wallet is expected to be injected into this library when it is instantiated. Here is an example:

```javascript
import SlpWallet from 'minimal-slp-wallet'
import PSFFPP from 'psffpp'

async function start() {
  // Instance the BCH wallet
  const wallet = new SlpWallet(undefined, {
    interface: 'consumer-api',
    restURL: 'https://free-bch.fullstack.cash'
  })
  await wallet.initialize()

  // Instance this library
  const psffpp = new PSFFPP({wallet})
}
start()
```

### Options

- `wallet` (required): an instance of minimal-slp-wallet.
- `ipfsGateway` (optional): alternative IPFS gateway URL.
- `feeRateSatPerByte` (optional, default `1`): mining fee rate for the Pin Claim
  transaction, in sats per byte of the signed transaction size. Must be a
  finite number `>= 0`. See "Claim transaction fee rate" below.

## Claim transaction fee rate

The Pin Claim transaction pays a mining fee of `max(ceil(size × rate), 500)`
sats, where `size` is the serialized size of the signed transaction (it depends
on the CID, the filename, and the DER signature). The rate defaults to 1
sat/byte, which is the rate this library has always used. The 500-sat floor is a
regression guard: a claim never pays less than the old hard-coded fee.

During BCH congestion, 1 sat/byte can be too low and the claim can be orphaned
as an under-priced transaction. Operators can raise the rate through the
constructor, with no deploy needed:

```javascript
// E.g. read it from a service-level env var.
const feeRateSatPerByte = Number(process.env.FEE_RATE_SAT_PER_BYTE || 1)

const psffpp = new PSFFPP({ wallet, feeRateSatPerByte })
```

The rate is deterministic and offline: the library never calls a fee oracle or
any other network service to pick a fee. The operator decides the rate. An
invalid rate (a string, a negative number, `NaN`, or `Infinity`) throws at
construction instead of silently quoting a bad fee. A rate of `0` is accepted,
but the 500-sat floor still applies, so it can not produce an unrelayable claim.

## Payment flow (PS010 v2.0.0)

Pins are paid in BCH satoshis. The PSF-token proof-of-burn of PS010 v1 is
retired: a current pin service accepts only BCH payments, and a claim that
points at a token-burn transaction is rejected.

1. `GET {pinService}/ipfs/payment-address` returns the operator's current
   `{ address, satsPerMb }` — the BCH payout address and the price in satoshis
   per megabyte (per year).
2. `requiredSatsBCH({ fileSizeBytes, satsPerMb })` returns the exact number of
   sats to pay. See "Quote the required sats" below.
3. Send that many sats to `address` in an ordinary BCH transaction.
4. Call `createPinClaimBCH()` with that transaction's id as `paymentTxid`.

The pin service validates the payment itself, not this library. It decodes the
payout address and each payment output to their CashAddr locking payload
(`P2PKH:<hash>` / `P2SH:<hash>`) before comparing, so the same address in another
encoding still matches. Both the payout address and the rate are operator
configured on the pin service (`PAYOUT_ADDRESS` and `SATS_PER_MB`); neither is
hard-coded in this library.

## Create a Pin Claim with a BCH payment

`createPinClaimBCH()` builds, signs, and broadcasts only the claim transaction.
The user has already sent the required sats to the pin-service payout address,
and that **payment txid** goes in field 2 of the OP_RETURN (claim format
unchanged). This library does not price or validate the payment.

```javascript
const { paymentTxid, claimTxid } = await psffpp.createPinClaimBCH({
  cid: 'bafkreih7eeixbkyvabqdde4g5mdourjidxpsgf6bgz6f7ouxqr24stg6f4',
  filename: 'test.txt',
  paymentTxid: 'f1ff81aaac7f755875306e31c9137b2bb010587feffeb4c7d42b462ef08db0df'
})
```

The claim OP_RETURN is unchanged from PS010 §5:

```text
6a04 00510000 | 20 <32B payment txid> | <len cid> <cid> | <len filename> <filename>
```

Every claim broadcast by this library is built by the same internal
`_buildClaimScript()` helper, so the wire format can not drift.

## Quote the required sats

The fee schedule (PS010 §3) is a pure function, exported alongside the class:

```javascript
import PSFFPP, { requiredSatsBCH } from 'psffpp'

const satsRequired = requiredSatsBCH({
  fileSizeBytes: 100000,
  satsPerMb: 2000 // from GET {pinService}/ipfs/payment-address
})
console.log(satsRequired) // 4000
```

    requiredSatsBCH({ fileSizeBytes, satsPerMb }) =
        max( ceil( fileSizeBytes / 1e6 * satsPerMb ),
             4000 )

The second term is the flat 4,000-sat minimum payment (PS010 §3.3, amended
2026-12-24). It replaces the old 100 KB minimum charge and subsumes the 546-sat
BCH dust bound. The floor is a pricing rule that lives inside this helper: do
not re-derive one in client code. It is also exported as `MIN_PAYMENT_SATS`
(4000 sats), so client code can reference the constant directly:

```javascript
import { MIN_PAYMENT_SATS, requiredSatsBCH } from 'psffpp'
```

`satsPerMb` must be a finite number >= 0. A rate of `0` is valid (matching the
normative `psffpp-payments` library) and returns the 4,000-sat floor.

*Note: PS010 §3 defines this function once, in the shared `psffpp-payments`
library. Until that library ships, this export is the client-side copy of the
same definition.*

## Legacy (read-only) API

These methods are PS009 / PS010 v1 leftovers. They are kept for backward
compatibility with historical data and are not part of the v2.0.0 payment path.
Do not use them for new pins: a current pin service rejects burn-based claims.

| Method | Legacy behaviour |
| --- | --- |
| `createPinClaim()` | Burned PSF tokens, then published a claim pointing at the burn txid (`pobTxid`). |
| `getMcWritePrice()` | Read the PSF Minting Council write price, in PSF tokens per MB. |
| `getWritePriceHistory()` | Read the history of that token-denominated write price. |

Use `createPinClaimBCH()` and `requiredSatsBCH()` instead. These methods will be
deleted in M5; this section will be removed with them.

# License
[MIT](LICENSE.md)
