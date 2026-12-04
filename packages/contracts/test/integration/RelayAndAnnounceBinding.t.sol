// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.32;

import {IntegrationBase, Note, NoteCreationParams} from './IntegrationBase.t.sol';
import {Vm} from 'forge-std/Vm.sol';
import {IERC5564Announcer} from 'interfaces/IERC5564Announcer.sol';
import {IPoolVault} from 'interfaces/IPoolVault.sol';
import {IPrivacyPoolRelay} from 'interfaces/IPrivacyPoolRelay.sol';
import {ProofLibV2} from 'libraries/ProofLibV2.sol';
import {MerkleTree} from 'test/helpers/MerkleTree.sol';
import {TransactProofMemory} from 'test/helpers/TestUtils.sol';
import {UpstreamPrivacyPoolRelay} from 'test/helpers/UpstreamPrivacyPoolRelay.sol';
import {UserIdentityLib} from 'test/helpers/UserIdentityLib.sol';

/// @notice Binding the WHOLE ERC-5564 announcement into the withdrawal proof, with real ZK proofs.
/// @dev Side by side against the same PoolVault, Entrypoint and Announcer:
///      - `_upstream`: a verbatim copy of PrivacyPoolRelay at upstream 61fac03 (address-only binding);
///      - `_privacyPoolRelay`: the patched relay from this branch.
///      The bound form is `TransactParams.data = abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))`.
///      `data` is already inside the proof context (`keccak256(abi.encode(transactParams, noteData))`), so no
///      circuit, verifier or PoolVault change is needed.
///      Stealth address and ephemeral key are a real ERC-5564 scheme 1 pair (worked example of the
///      ephmoney stealth-receive SDK, demo keys never funded on a real network): only `_EPH_PUB` lets the receiver's
///      viewing key derive `_STEALTH`.
contract RelayAndAnnounceBindingIntegration is IntegrationBase {
  using MerkleTree for MerkleTree.Tree;
  using TransactProofMemory for ProofLibV2.TransactProof;
  using UserIdentityLib for UserIdentityLib.UserIdentity;

  uint256 internal constant RELAY_FEE = 0.05 ether;
  uint256 internal constant SCHEME_ID = 1;
  address internal constant _STEALTH = 0xF236126F35184De906A7Cdeb00432a682F8352F4;
  bytes internal constant _EPH_PUB = hex'0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555d';
  bytes internal constant _METADATA = hex'c1';
  /// @dev Any other valid compressed secp256k1 point (the generator G): a well-formed but wrong ephemeral key
  bytes internal constant _WRONG_EPH_PUB = hex'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

  bytes32 internal constant _ANNOUNCEMENT_TOPIC = keccak256('Announcement(uint256,address,address,bytes,bytes)');

  address internal _relayer;
  address internal _attacker;
  UpstreamPrivacyPoolRelay internal _upstream;

  function setUp() public override {
    super.setUp();
    if (_usingSepoliaDeployment) vm.skip(true);
    alice = _registerInKeystore(alice);
    _relayer = makeAddr('relayer');
    _attacker = makeAddr('frontRunner');
    _upstream = new UpstreamPrivacyPoolRelay(_poolVault, _entrypoint, _privacyPoolRelay.ANNOUNCER());
  }

  /*///////////////////////////////////////////////////////////////
                              HELPERS
  ///////////////////////////////////////////////////////////////*/

  function _announcement(bytes memory _ephPub) internal pure returns (IPrivacyPoolRelay.Announcement memory) {
    return IPrivacyPoolRelay.Announcement({
      schemeId: SCHEME_ID, stealthAddress: _STEALTH, ephemeralPubKey: _ephPub, metadata: _METADATA
    });
  }

  function _payout() internal view returns (IPrivacyPoolRelay.PayoutRouting memory) {
    return IPrivacyPoolRelay.PayoutRouting({
      recipient: _STEALTH, feeRecipient: charlie.addr, feeAmount: RELAY_FEE, nativeGas: 0
    });
  }

  function _plainData() internal view returns (bytes memory) {
    return abi.encode(_payout());
  }

  function _boundData() internal view returns (bytes memory) {
    return abi.encode(_payout(), keccak256(abi.encode(_announcement(_EPH_PUB))));
  }

  /// @dev Fresh deposit by alice + a REAL Groth16 transact proof (snarkjs via FFI) withdrawing all of it to
  ///      `_STEALTH` through `_processor`, with `_data` as the proof-bound payout data.
  function _proveWithdrawal(
    address _processor,
    bytes memory _data
  ) internal returns (ProofLibV2.TransactProof memory _txProof, IPoolVault.TransactParams memory _params) {
    Note memory _note = _deposit(alice, address(_token), SAMPLE_VALUE);
    vm.warp(vm.getBlockTimestamp() + 1);
    _params = IPoolVault.TransactParams({processor: _processor, data: _data});
    NoteCreationParams memory _change = alice.receiveNote(0, _note.inputLabel);
    Note[] memory _notes = new Note[](1);
    _notes[0] = _note;
    NoteCreationParams[] memory _outputs = new NoteCreationParams[](1);
    _outputs[0] = _change;
    _txProof = _buildTransactProof({
      _notes: _notes,
      _spender: alice,
      _noteCreationParams: _outputs,
      _amountOut: SAMPLE_VALUE,
      _context: _hashTransactContext(_params, _defaultTransactNoteData)
    });
  }

  /// @dev Returns the ephemeral keys of every ERC-5564 Announcement in the recorded logs
  function _announcedKeys(Vm.Log[] memory _logs) internal pure returns (bytes[] memory _keys) {
    uint256 _n;
    for (uint256 _i; _i < _logs.length; ++_i) {
      if (_logs[_i].topics[0] == _ANNOUNCEMENT_TOPIC) ++_n;
    }
    _keys = new bytes[](_n);
    _n = 0;
    for (uint256 _i; _i < _logs.length; ++_i) {
      if (_logs[_i].topics[0] == _ANNOUNCEMENT_TOPIC) {
        (_keys[_n++],) = abi.decode(_logs[_i].data, (bytes, bytes));
      }
    }
  }

  /*///////////////////////////////////////////////////////////////
              CURRENT v2 (UPSTREAM): THE WEAKNESS
  ///////////////////////////////////////////////////////////////*/

  /// @notice Upstream: anyone holding the relay calldata (public mempool, or the relayer itself) can submit
  ///   the real proof with a wrong ephemeral key. Funds land at the stealth address, the only announcement
  ///   for it carries the wrong key, the receiver's scan never derives `_STEALTH`, and the honest submission
  ///   then reverts because the nullifier is spent.
  function test_upstream_acceptsSwappedEphemeralKey() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_upstream), _plainData());

    vm.recordLogs();
    vm.prank(_attacker);
    _upstream.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_WRONG_EPH_PUB));
    bytes[] memory _keys = _announcedKeys(vm.getRecordedLogs());

    assertEq(_balanceOf(address(_token), _STEALTH), SAMPLE_VALUE - RELAY_FEE, 'funds landed at the stealth address');
    assertEq(_keys.length, 1, 'one announcement');
    assertEq(_keys[0], _WRONG_EPH_PUB, 'the announcement carries the WRONG ephemeral key');

    vm.prank(_relayer);
    vm.expectRevert();
    _upstream.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_EPH_PUB));
  }

  /// @notice Upstream: a client cannot fix this on its own. Even if the wallet commits the announcement hash in
  ///   the proof-bound data, the upstream relay ignores the tail and still accepts a swapped key.
  function test_upstream_ignoresAnnouncementCommitmentInData() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_upstream), _boundData());

    vm.prank(_attacker);
    _upstream.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_WRONG_EPH_PUB));
    assertEq(_balanceOf(address(_token), _STEALTH), SAMPLE_VALUE - RELAY_FEE);
  }

  /// @notice Upstream: the same stealth proof can also be pushed through plain `relay()`: paid, never announced.
  function test_upstream_stealthProofRelayedWithoutAnyAnnouncement() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_upstream), _boundData());

    vm.recordLogs();
    vm.prank(_attacker);
    _upstream.relay(_proof, _params, _defaultTransactNoteData);
    assertEq(_announcedKeys(vm.getRecordedLogs()).length, 0, 'no announcement at all');
    assertEq(_balanceOf(address(_token), _STEALTH), SAMPLE_VALUE - RELAY_FEE);
  }

  /*///////////////////////////////////////////////////////////////
                        PATCHED: THE FIX
  ///////////////////////////////////////////////////////////////*/

  function test_patched_boundAnnouncementRelaysAndAnnounces() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_privacyPoolRelay), _boundData());

    vm.expectEmit(address(_privacyPoolRelay.ANNOUNCER()));
    emit IERC5564Announcer.Announcement(SCHEME_ID, _STEALTH, address(_privacyPoolRelay), _EPH_PUB, _METADATA);
    vm.prank(_relayer);
    _privacyPoolRelay.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_EPH_PUB));

    _assertProofWasSpent(_proof, vm.getBlockTimestamp());
    assertEq(_balanceOf(address(_token), _STEALTH), SAMPLE_VALUE - RELAY_FEE);
    assertEq(_balanceOf(address(_token), charlie.addr), RELAY_FEE);
  }

  /// @notice Patched: the front-run with a wrong key reverts and burns nothing; the honest call then succeeds
  function test_patched_rejectsSwappedEphemeralKey() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_privacyPoolRelay), _boundData());

    vm.prank(_attacker);
    vm.expectRevert(IPrivacyPoolRelay.PrivacyPoolRelay_AnnouncementNotBound.selector);
    _privacyPoolRelay.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_WRONG_EPH_PUB));

    vm.recordLogs();
    vm.prank(_relayer);
    _privacyPoolRelay.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_EPH_PUB));
    bytes[] memory _keys = _announcedKeys(vm.getRecordedLogs());
    assertEq(_keys.length, 1);
    assertEq(_keys[0], _EPH_PUB, 'the only announcement carries the right key');
    assertEq(_balanceOf(address(_token), _STEALTH), SAMPLE_VALUE - RELAY_FEE);
  }

  /// @notice Patched: metadata (view tag) and scheme id are bound too
  function test_patched_rejectsSwappedMetadataOrScheme() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_privacyPoolRelay), _boundData());

    IPrivacyPoolRelay.Announcement memory _a = _announcement(_EPH_PUB);
    _a.metadata = hex'00';
    vm.prank(_attacker);
    vm.expectRevert(IPrivacyPoolRelay.PrivacyPoolRelay_AnnouncementNotBound.selector);
    _privacyPoolRelay.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _a);

    _a = _announcement(_EPH_PUB);
    _a.schemeId = 2;
    vm.prank(_attacker);
    vm.expectRevert(IPrivacyPoolRelay.PrivacyPoolRelay_AnnouncementNotBound.selector);
    _privacyPoolRelay.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _a);
  }

  /// @notice Patched: a proof that commits to an announcement cannot be executed without it
  function test_patched_boundProofCannotSkipTheAnnouncement() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_privacyPoolRelay), _boundData());

    vm.prank(_attacker);
    vm.expectRevert(IPrivacyPoolRelay.PrivacyPoolRelay_AnnouncementRequired.selector);
    _privacyPoolRelay.relay(_proof, _params, _defaultTransactNoteData);

    ProofLibV2.TransactProof[] memory _proofs = new ProofLibV2.TransactProof[](1);
    _proofs[0] = _proof;
    IPoolVault.TransactParams[] memory _paramsArr = new IPoolVault.TransactParams[](1);
    _paramsArr[0] = _params;
    IPoolVault.NoteData[][] memory _notes = new IPoolVault.NoteData[][](1);
    _notes[0] = _defaultTransactNoteData;
    vm.prank(_attacker);
    vm.expectRevert(IPrivacyPoolRelay.PrivacyPoolRelay_AnnouncementRequired.selector);
    _privacyPoolRelay.relayBatch(_proofs, _paramsArr, _notes);
  }

  /// @notice Patched: stripping or replacing the commitment changes `data`, so the proof context no longer matches
  function test_patched_commitmentCannotBeStrippedOrReplaced() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_privacyPoolRelay), _boundData());

    IPoolVault.TransactParams memory _stripped =
      IPoolVault.TransactParams({processor: _params.processor, data: _plainData()});
    vm.prank(_attacker);
    vm.expectRevert(IPoolVault.PoolVault_ProofContextMismatch.selector);
    _privacyPoolRelay.relayAndAnnounce(_proof, _stripped, _defaultTransactNoteData, _announcement(_WRONG_EPH_PUB));

    IPoolVault.TransactParams memory _replaced = IPoolVault.TransactParams({
      processor: _params.processor, data: abi.encode(_payout(), keccak256(abi.encode(_announcement(_WRONG_EPH_PUB))))
    });
    vm.prank(_attacker);
    vm.expectRevert(IPoolVault.PoolVault_ProofContextMismatch.selector);
    _privacyPoolRelay.relayAndAnnounce(_proof, _replaced, _defaultTransactNoteData, _announcement(_WRONG_EPH_PUB));
  }

  /// @notice Patched: the plain 128 byte form is unchanged (existing clients keep working, address-only binding)
  function test_patched_plainFormIsBackwardCompatible() external {
    (ProofLibV2.TransactProof memory _proof, IPoolVault.TransactParams memory _params) =
      _proveWithdrawal(address(_privacyPoolRelay), _plainData());
    vm.prank(_relayer);
    _privacyPoolRelay.relayAndAnnounce(_proof, _params, _defaultTransactNoteData, _announcement(_EPH_PUB));
    assertEq(_balanceOf(address(_token), _STEALTH), SAMPLE_VALUE - RELAY_FEE);
  }

  /*///////////////////////////////////////////////////////////////
                              GAS
  ///////////////////////////////////////////////////////////////*/

  /// @dev Each gas test runs from a fresh fork state with one deposit and one real proof, so the three numbers
  ///      differ only by the relay code path and the 32 extra bytes of `data`.
  function _measure(address _relayAddr, bytes memory _data, string memory _label) internal {
    (ProofLibV2.TransactProof memory _p, IPoolVault.TransactParams memory _t) = _proveWithdrawal(_relayAddr, _data);
    IPrivacyPoolRelay.Announcement memory _a = _announcement(_EPH_PUB);
    vm.prank(_relayer);
    IPrivacyPoolRelay(_relayAddr).relayAndAnnounce(_p, _t, _defaultTransactNoteData, _a);
    emit log_named_uint(_label, vm.lastCallGas().gasTotalUsed);
  }

  function test_gas_upstreamPlain() external {
    _measure(address(_upstream), _plainData(), 'gas upstream relayAndAnnounce, plain data');
  }

  function test_gas_patchedPlain() external {
    _measure(address(_privacyPoolRelay), _plainData(), 'gas patched relayAndAnnounce, plain data');
  }

  function test_gas_patchedBound() external {
    _measure(address(_privacyPoolRelay), _boundData(), 'gas patched relayAndAnnounce, bound data');
  }
}
