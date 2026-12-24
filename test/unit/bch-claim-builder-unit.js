/*
  Unit tests for the PS010 v2.0.0 BCH claim builder:

  - _buildClaimScript(): the Pin Claim OP_RETURN, shared by the (deprecated)
    proof-of-burn path and the BCH payment path.
  - createPinClaimBCH(): builds + broadcasts a claim that references a BCH
    payment txid. No pricing, no token logic.
  - requiredSatsBCH(): the client-side copy of the pinned pin-service fee
    schedule (PS010 §3), including the flat 4,000-sat minimum payment.
*/

import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import PSFFPP, { MIN_PAYMENT_SATS, requiredSatsBCH } from '../../index.js'
import { MockBchWallet } from '../mocks/wallet.js'

// A 32-byte payment txid, in the byte order it is written to the chain.
const PAYMENT_TXID = 'aa'.repeat(32)
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
const FILENAME = 'example.txt'

describe('#BCH-claim-builder', () => {
  let sandbox
  let uut
  let wallet

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    wallet = new MockBchWallet()
    uut = new PSFFPP({ wallet })
  })

  afterEach(() => sandbox.restore())

  describe('#_buildClaimScript', () => {
    it('should build the PS010 claim OP_RETURN', () => {
      const result = uut._buildClaimScript({ paymentTxid: PAYMENT_TXID, cid: CID, filename: FILENAME })

      assert.isTrue(Buffer.isBuffer(result))

      const hex = result.toString('hex')

      // Lokad: OP_RETURN + 4-byte push of 00510000 (PS010 §5.1).
      assert.isTrue(hex.startsWith('6a0400510000'))

      // Field 2: a 32-byte push of the payment txid.
      const field2Offset = '6a0400510000'.length
      assert.equal(hex.slice(field2Offset, field2Offset + 2), '20')
      assert.equal(hex.slice(field2Offset + 2, field2Offset + 66), PAYMENT_TXID)

      // Fields 3 and 4: length-prefixed UTF-8 CID and filename.
      const expected = '6a0400510000' +
        '20' + PAYMENT_TXID +
        Buffer.from([Buffer.byteLength(CID)]).toString('hex') +
        Buffer.from(CID).toString('hex') +
        Buffer.from([Buffer.byteLength(FILENAME)]).toString('hex') +
        Buffer.from(FILENAME).toString('hex')

      assert.equal(hex, expected)
    })

    it('should reject a payment txid that is not 32 bytes', () => {
      try {
        uut._buildClaimScript({ paymentTxid: 'abcd', cid: CID, filename: FILENAME })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'paymentTxid must be a 32 byte (64 hex character) txid')
      }
    })

    it('should throw if payment txid is not included', () => {
      try {
        uut._buildClaimScript({ cid: CID, filename: FILENAME })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'paymentTxid required to build a pin claim.')
      }
    })

    it('should throw if CID is not included', () => {
      try {
        uut._buildClaimScript({ paymentTxid: PAYMENT_TXID, filename: FILENAME })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'cid required to generate pin claim.')
      }
    })

    it('should throw if filename is not included', () => {
      try {
        uut._buildClaimScript({ paymentTxid: PAYMENT_TXID, cid: CID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'filename required to generate pin claim.')
      }
    })
  })

  describe('#createPinClaimBCH', () => {
    it('should build and broadcast a claim with the payment txid in field 2', async () => {
      const result = await uut.createPinClaimBCH({
        cid: CID,
        filename: FILENAME,
        paymentTxid: PAYMENT_TXID
      })

      assert.equal(result.paymentTxid, PAYMENT_TXID)
      // The mock wallet returns a fixed value from broadcast().
      assert.equal(result.claimTxid, 'fake-txid')
    })

    it('should not touch the PSF token path', async () => {
      const burnSpy = sandbox.spy(wallet, 'burnTokens')
      const priceSpy = sandbox.spy(wallet, 'getPsfWritePrice')

      await uut.createPinClaimBCH({ cid: CID, filename: FILENAME, paymentTxid: PAYMENT_TXID })

      assert.isFalse(burnSpy.called, 'burnTokens() must not be called')
      assert.isFalse(priceSpy.called, 'getPsfWritePrice() must not be called')
    })

    it('should throw if payment txid is not included', async () => {
      try {
        await uut.createPinClaimBCH({ cid: CID, filename: FILENAME })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'paymentTxid required to generate a BCH pin claim.')
      }
    })

    it('should throw if CID is not included', async () => {
      try {
        await uut.createPinClaimBCH({ filename: FILENAME, paymentTxid: PAYMENT_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'cid required to generate pin claim.')
      }
    })

    it('should throw if filename is not included', async () => {
      try {
        await uut.createPinClaimBCH({ cid: CID, paymentTxid: PAYMENT_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'filename required to generate pin claim.')
      }
    })

    it('should catch, report, and throw errors', async () => {
      try {
        sandbox.stub(uut, '_broadcastClaim').rejects(new Error('test error'))

        await uut.createPinClaimBCH({ cid: CID, filename: FILENAME, paymentTxid: PAYMENT_TXID })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'test error')
      }
    })
  })

  describe('#constructor feeRateSatPerByte', () => {
    it('should default to 1 sat/byte (today\'s behaviour)', () => {
      assert.equal(uut.feeRateSatPerByte, 1)

      // Regression guard: default construction keeps the 1 sat/byte rule and
      // the 500-sat floor.
      assert.equal(uut._claimTxFee(1234), 1234)
      assert.equal(uut._claimTxFee(100), 500)
    })

    it('should accept an operator-configured fee rate', () => {
      uut = new PSFFPP({ wallet, feeRateSatPerByte: 3.5 })

      assert.equal(uut.feeRateSatPerByte, 3.5)
      assert.equal(uut._claimTxFee(1234), 4319)
      assert.equal(uut._claimTxFee(100), 500)
    })

    it('should accept a zero rate, but the 500-sat floor still applies', () => {
      // A rate of 0 is a valid (finite, non-negative) configuration: it means
      // "do not scale with size". The floor keeps the claim relayable, so this
      // can never produce an unsafe (unrelayable) transaction.
      uut = new PSFFPP({ wallet, feeRateSatPerByte: 0 })

      assert.equal(uut.feeRateSatPerByte, 0)
      assert.equal(uut._claimTxFee(100000), 500)
    })

    it('should throw on an unusable fee rate', () => {
      const badRates = ['3', -1, -0.5, NaN, Infinity, -Infinity, null]

      for (const feeRateSatPerByte of badRates) {
        try {
          uut = new PSFFPP({ wallet, feeRateSatPerByte })

          assert.fail(`Unexpected code path for rate: ${feeRateSatPerByte}`)
        } catch (err) {
          assert.include(err.message, 'feeRateSatPerByte must be a finite number >= 0')
        }
      }
    })
  })

  describe('#_claimTxFee', () => {
    it('should apply the 500-sat fee floor to small transactions', () => {
      // The pre-existing hard-coded fee (500 sats) is the floor, so this change
      // can never make a claim cheaper than it used to be.
      assert.equal(uut._claimTxFee(0), 500)
      assert.equal(uut._claimTxFee(250), 500)
      assert.equal(uut._claimTxFee(500), 500)
    })

    it('should charge 1 sat/byte above the floor', () => {
      assert.equal(uut._claimTxFee(501), 501)
      assert.equal(uut._claimTxFee(1234), 1234)
      assert.equal(uut._claimTxFee(2000), 2000)
    })

    it('should round up a fractional size', () => {
      assert.equal(uut._claimTxFee(1234.2), 1235)
    })

    it('should charge 2 sat/byte above the floor, and the floor below it', () => {
      // Above the floor: size × rate.
      assert.equal(uut._claimTxFee(501, 2), 1002)
      assert.equal(uut._claimTxFee(1234, 2), 2468)

      // Below the floor: ceil(250 × 2) = 500, exactly the floor.
      assert.equal(uut._claimTxFee(250, 2), 500)
      assert.equal(uut._claimTxFee(100, 2), 500)
    })

    it('should charge 3 sat/byte above the floor, and the floor below it', () => {
      // Above the floor: size × rate.
      assert.equal(uut._claimTxFee(501, 3), 1503)
      assert.equal(uut._claimTxFee(1234, 3), 3702)

      // Below the floor: ceil(100 × 3) = 300, lifted to the 500-sat floor.
      assert.equal(uut._claimTxFee(100, 3), 500)
      assert.equal(uut._claimTxFee(166, 3), 500)
      // 167 × 3 = 501, the first size that clears the floor at 3 sat/byte.
      assert.equal(uut._claimTxFee(167, 3), 501)
    })

    it('should support a fractional rate', () => {
      assert.equal(uut._claimTxFee(1000, 3.5), 3500)
      assert.equal(uut._claimTxFee(1000, 0.5), 500)
      assert.equal(uut._claimTxFee(1001, 0.5), 501)
    })

    it('should default the rate to the configured feeRateSatPerByte', () => {
      uut = new PSFFPP({ wallet, feeRateSatPerByte: 4 })

      assert.equal(uut._claimTxFee(600), 2400)
    })

    it('should throw on an unusable size', () => {
      try {
        uut._claimTxFee('500')

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'txSizeBytes must be a finite number')
      }
    })

    it('should throw on an unusable rate parameter', () => {
      const badRates = ['3', -1, NaN, Infinity, null]

      for (const rate of badRates) {
        try {
          uut._claimTxFee(500, rate)

          assert.fail(`Unexpected code path for rate: ${rate}`)
        } catch (err) {
          assert.include(err.message, 'rate must be a finite number >= 0')
        }
      }
    })
  })

  describe('#_broadcastClaim fee', () => {
    const UTXO_VALUE = 100000

    // Record every TX built by _broadcastClaim(), so the fee can be read off
    // the broadcast transaction (change value = utxo value - fee) without any
    // network calls. Each build is a real signed transaction.
    const recordBuiltTxs = () => {
      const RealTransactionBuilder = wallet.bchjs.TransactionBuilder
      const builtTxs = []

      class RecordingTransactionBuilder extends RealTransactionBuilder {
        build () {
          const tx = super.build()
          builtTxs.push(tx)
          return tx
        }
      }

      wallet.bchjs.TransactionBuilder = RecordingTransactionBuilder

      return builtTxs
    }

    const feeOf = (tx) => UTXO_VALUE - tx.outs[1].value

    it('should derive the fee from the signed TX size at 1 sat/byte', async () => {
      const builtTxs = recordBuiltTxs()

      await uut.createPinClaimBCH({ cid: CID, filename: FILENAME, paymentTxid: PAYMENT_TXID })

      // The last build is the one whose hex was broadcast.
      const tx = builtTxs[builtTxs.length - 1]
      const fee = feeOf(tx)

      assert.isAtLeast(fee, tx.byteLength(), 'fee must cover at least 1 sat/byte')
      assert.isAtLeast(fee, 500, 'fee must never drop below the old hard-coded fee')

      // A short filename keeps the claim under 500 bytes, so the floor applies.
      assert.equal(fee, uut._claimTxFee(tx.byteLength()))
      assert.equal(fee, 500)
    })

    it('should charge a bigger fee for a long filename', async () => {
      const builtTxs = recordBuiltTxs()

      await uut.createPinClaimBCH({ cid: CID, filename: FILENAME, paymentTxid: PAYMENT_TXID })
      const shortTx = builtTxs[builtTxs.length - 1]
      const shortFee = feeOf(shortTx)

      builtTxs.length = 0

      // A long filename makes a big OP_RETURN, which makes a big (and
      // therefore more expensive) claim transaction.
      const longFilename = `${'a'.repeat(300)}.txt`
      await uut.createPinClaimBCH({ cid: CID, filename: longFilename, paymentTxid: PAYMENT_TXID })
      const longTx = builtTxs[builtTxs.length - 1]
      const longFee = feeOf(longTx)

      assert.isAbove(longTx.byteLength(), shortTx.byteLength())
      assert.isAbove(longFee, shortFee)
      assert.isAbove(longFee, 500, 'long claim fee must be size-derived, not the floor')
      assert.isAtLeast(longFee, longTx.byteLength())
      assert.equal(longFee, uut._claimTxFee(longTx.byteLength()))
    })

    it('should converge on a covering fee at a higher rate (3 sat/byte, long filename)', async () => {
      const rate = 3
      uut = new PSFFPP({ wallet, feeRateSatPerByte: rate })
      const builtTxs = recordBuiltTxs()

      // A long filename makes a ~600-byte claim, so size × rate is well above
      // the 500-sat floor and the two-pass fee loop has to grow the fee.
      const longFilename = `${'a'.repeat(300)}.txt`
      await uut.createPinClaimBCH({ cid: CID, filename: longFilename, paymentTxid: PAYMENT_TXID })

      const tx = builtTxs[builtTxs.length - 1]
      const fee = feeOf(tx)

      // Convergence: the loop must exit (≤3 builds) with a fee that covers the
      // configured rate on the TX that is actually broadcast.
      assert.isAtMost(builtTxs.length, 3, 'fee loop must converge within 3 builds')
      assert.isAbove(fee, 500, 'long claim fee must be size-derived, not the floor')
      assert.isAtLeast(fee, Math.ceil(tx.byteLength() * rate), 'fee must cover 3 sat/byte')
      assert.equal(fee, uut._claimTxFee(tx.byteLength(), rate))
    })

    it('should apply a custom fee rate to the built and signed TX', async () => {
      const rate = 3.5
      uut = new PSFFPP({ wallet, feeRateSatPerByte: rate })
      const builtTxs = recordBuiltTxs()

      // 298-char filename: long enough that 3.5 sat/byte dominates the floor,
      // and a length where the DER signature size stays stable between passes,
      // so the fee settles exactly on size × rate.
      const longFilename = `${'a'.repeat(298)}.txt`
      await uut.createPinClaimBCH({ cid: CID, filename: longFilename, paymentTxid: PAYMENT_TXID })

      const tx = builtTxs[builtTxs.length - 1]
      const fee = feeOf(tx)
      const expectedFee = Math.max(Math.ceil(tx.byteLength() * rate), 500)

      assert.equal(fee, expectedFee)
      assert.equal(fee, uut._claimTxFee(tx.byteLength(), rate))
      // The change output reflects the higher fee: utxo value - fee.
      assert.equal(tx.outs[1].value, UTXO_VALUE - fee)
      // It is materially more than the default 1 sat/byte would charge.
      assert.isAbove(fee, uut._claimTxFee(tx.byteLength(), 1))
    })
  })

  describe('#createPinClaim (deprecated burn path)', () => {
    it('should use the shared claim builder with the proof-of-burn txid', async () => {
      sandbox.stub(wallet, 'getPsfWritePrice').resolves(1)
      sandbox.stub(wallet, 'burnTokens').resolves(PAYMENT_TXID)
      sandbox.stub(uut.bchjs.Util, 'sleep').resolves(true)
      const broadcastStub = sandbox.stub(uut, '_broadcastClaim').resolves('claim-txid')

      const result = await uut.createPinClaim({
        cid: CID,
        filename: FILENAME,
        fileSizeInMegabytes: 1
      })

      assert.equal(result.pobTxid, PAYMENT_TXID)
      assert.equal(result.claimTxid, 'claim-txid')

      // The burn path and the BCH path must build the claim identically.
      assert.isTrue(broadcastStub.calledOnce)
      assert.deepEqual(broadcastStub.firstCall.args[0], {
        paymentTxid: PAYMENT_TXID,
        cid: CID,
        filename: FILENAME
      })
    })
  })

  describe('#requiredSatsBCH', () => {
    it('should charge the flat 4,000-sat minimum for small files', () => {
      // 50 KB at 2000 sats/MB: metered 100; minimum 4000.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 50000, satsPerMb: 2000 }), 4000)
    })

    it('should charge the flat 4,000-sat minimum for an empty file', () => {
      assert.equal(requiredSatsBCH({ fileSizeBytes: 0, satsPerMb: 2000 }), 4000)
    })

    it('should charge the flat 4,000-sat minimum for a 1-byte file', () => {
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1, satsPerMb: 2000 }), 4000)
    })

    it('should charge the flat 4,000-sat minimum for a 90 KB file', () => {
      assert.equal(requiredSatsBCH({ fileSizeBytes: 90000, satsPerMb: 2000 }), 4000)
    })

    it('should charge the flat 4,000-sat minimum at exactly 100 KB, without floating point drift', () => {
      // 100000 / 1e6 * 5700 = 570 in exact arithmetic; the minimum lifts it.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 100000, satsPerMb: 5700 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 100000, satsPerMb: 2000 }), 4000)
    })

    it('should charge the flat 4,000-sat minimum when the metered charge is below it (high rate, tiny file)', () => {
      // 100 KB at 10000 sats/MB: metered 1000; minimum 4000.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 100000, satsPerMb: 10000 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1, satsPerMb: 10000 }), 4000)
    })

    it('should charge the flat 4,000-sat minimum for a very small non-zero rate', () => {
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1, satsPerMb: 1 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 100000, satsPerMb: 1 }), 4000)
    })

    it('should accept a zero rate and charge the flat 4,000-sat floor', () => {
      assert.equal(requiredSatsBCH({ fileSizeBytes: 0, satsPerMb: 0 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1000000, satsPerMb: 0 }), 4000)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 100000000, satsPerMb: 0 }), 4000)
    })

    it('should export MIN_PAYMENT_SATS as 4000', () => {
      assert.equal(MIN_PAYMENT_SATS, 4000)
    })

    it('should meter files above the 4,000-sat floor at 5700 sats/MB', () => {
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1000000, satsPerMb: 5700 }), 5700)
      assert.equal(requiredSatsBCH({ fileSizeBytes: 2000000, satsPerMb: 5700 }), 11400)
    })

    it('should cross from the 4,000-sat floor into metered pricing at 4,000 sats', () => {
      // At 2000 sats/MB, metered amount reaches 4000 sats at 2,000,000 bytes.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 2000000, satsPerMb: 2000 }), 4000)
      // 2,000,001 bytes = 4000.002 sats -> 4001, above the floor.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 2000001, satsPerMb: 2000 }), 4001)
    })

    it('should round up metered amounts above the 4,000-sat floor', () => {
      // 1,000,001 bytes at 5700 sats/MB = 5700.0057 sats -> 5701.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 1000001, satsPerMb: 5700 }), 5701)
      // 2,000,001 bytes at 2000 sats/MB = 4000.002 sats -> 4001.
      assert.equal(requiredSatsBCH({ fileSizeBytes: 2000001, satsPerMb: 2000 }), 4001)
    })

    it('should match the pinned pin-service formula', () => {
      // Parity check against the definition in PS010 §3.3. Integer
      // multiplication first, so the two copies cannot drift. Both copies apply
      // the flat 4,000-sat minimum payment.
      const sizes = [0, 1, 1000, 50000, 99999, 100000, 100001, 150000, 999999, 1000000, 2000000, 12345678]
      const rates = [1, 100, 2000, 2500, 5700, 100000]
      const MIN_PAYMENT_SATS = 4000

      for (const satsPerMb of rates) {
        for (const fileSizeBytes of sizes) {
          const expected = Math.max(
            Math.ceil((fileSizeBytes * satsPerMb) / 1000000),
            MIN_PAYMENT_SATS
          )

          assert.equal(
            requiredSatsBCH({ fileSizeBytes, satsPerMb }),
            expected,
            `mismatch for ${fileSizeBytes} bytes at ${satsPerMb} sats/MB`
          )
        }
      }
    })

    it('should throw on an unusable file size', () => {
      try {
        requiredSatsBCH({ fileSizeBytes: '1000', satsPerMb: 2000 })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(err.message, 'fileSizeBytes must be a finite number')
      }
    })

    it('should throw on an unusable rate', () => {
      const badRates = [-1, -0.01, NaN, Infinity, -Infinity, '2000', undefined]

      for (const satsPerMb of badRates) {
        try {
          requiredSatsBCH({ fileSizeBytes: 1000, satsPerMb })

          assert.fail(`Unexpected code path for satsPerMb=${String(satsPerMb)}`)
        } catch (err) {
          assert.include(err.message, 'satsPerMb must be a finite number >= 0')
        }
      }
    })

    it('should be reachable from the default export as a static property', () => {
      assert.equal(PSFFPP.requiredSatsBCH, requiredSatsBCH)
    })
  })
})
