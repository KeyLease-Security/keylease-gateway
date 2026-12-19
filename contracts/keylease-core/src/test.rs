extern crate std;

use crate::{
    calculate_payout, validate_service_id, Error, KeyleaseCore, KeyleaseCoreClient, Lease,
    CONTRACT_VERSION, MAX_LEASE_DURATION, MAX_PRICE_PER_CALL, MAX_SERVICE_LEN, MIN_LEASE_DURATION,
    MIN_SERVICE_LEN,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env, String,
};

struct Harness {
    env: Env,
    contract_id: Address,
    admin: Address,
    gateway: Address,
    consumer: Address,
    provider: Address,
    token: Address,
    client: KeyleaseCoreClient<'static>,
}

fn service_id(env: &Env) -> String {
    String::from_str(env, "weather-api")
}

fn setup() -> Harness {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let gateway = Address::generate(&env);
    let provider = Address::generate(&env);
    let consumer = Address::generate(&env);

    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    StellarAssetClient::new(&env, &token).mint(&consumer, &1_000_000);

    let contract_id = env.register(KeyleaseCore, ());
    let client = KeyleaseCoreClient::new(&env, &contract_id);
    client.init(&admin, &token, &gateway);

    Harness {
        env,
        contract_id,
        admin,
        gateway,
        consumer,
        provider,
        token,
        client,
    }
}

fn register(h: &Harness) {
    h.client
        .register_service(&h.provider, &service_id(&h.env), &1_000);
}

fn balance(h: &Harness, who: &Address) -> i128 {
    TokenClient::new(&h.env, &h.token).balance(who)
}

fn next_test_random(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

fn assert_service_id_matches_rule(h: &Harness, candidate: &str) {
    let bytes = candidate.as_bytes();
    let expected = (MIN_SERVICE_LEN as usize..=MAX_SERVICE_LEN as usize).contains(&bytes.len())
        && bytes.iter().all(|&byte| {
            matches!(
                byte,
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.'
            )
        });
    let service = String::from_str(&h.env, candidate);

    assert_eq!(
        validate_service_id(&service).is_ok(),
        expected,
        "unexpected validation result for bytes {bytes:?}"
    );

    if expected {
        h.client.register_service(&h.provider, &service, &100);
        assert_eq!(h.client.get_service(&service).service, service);
    }
}

#[test]
fn payout_checked_arithmetic_near_i128_max_and_zero_usage() {
    let (payable, refund) = calculate_payout(i128::MAX, 1, 3).unwrap();
    assert_eq!(payable.checked_add(refund), Some(i128::MAX));

    let err = calculate_payout(i128::MAX, u32::MAX, 1).unwrap_err();
    assert_eq!(err, Error::InvalidAmount);

    let (payable, refund) = calculate_payout(i128::MAX, 0, 10).unwrap();
    assert_eq!(payable, 0);
    assert_eq!(refund, i128::MAX);
    assert_eq!(payable + refund, i128::MAX);
}

#[test]
fn init_is_one_time_and_exposes_config() {
    let h = setup();
    let config = h.client.get_config();
    assert_eq!(config.admin, h.admin);
    assert_eq!(config.gateway, h.gateway);
    assert_eq!(config.token, h.token);
    assert_eq!(config.lease_count, 0);

    let err = h
        .client
        .try_init(&h.admin, &h.token, &h.gateway)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::AlreadyInitialized);
}

#[test]
fn version_matches_crate_version_and_is_semver_before_init() {
    assert_eq!(CONTRACT_VERSION, env!("CARGO_PKG_VERSION"));

    let env = Env::default();
    let contract_id = env.register(KeyleaseCore, ());
    let client = KeyleaseCoreClient::new(&env, &contract_id);
    assert_eq!(client.version(), String::from_str(&env, CONTRACT_VERSION));

    let version_parts: std::vec::Vec<_> = CONTRACT_VERSION.split('.').collect();
    assert_eq!(version_parts.len(), 3);
    assert!(version_parts
        .iter()
        .all(|part| { !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()) }));
}

#[test]
fn reading_before_init_fails() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(KeyleaseCore, ());
    let client = KeyleaseCoreClient::new(&env, &contract_id);
    let who = Address::generate(&env);
    let err = client
        .try_register_service(&who, &String::from_str(&env, "x"), &10)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::NotInitialized);
}

#[test]
fn register_service_rejects_non_positive_price() {
    let h = setup();
    let err = h
        .client
        .try_register_service(&h.provider, &service_id(&h.env), &0)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidPrice);

    let svc = h
        .client
        .register_service(&h.provider, &service_id(&h.env), &1_000);
    assert!(svc.active);
    assert_eq!(svc.price_per_call, 1_000);
    assert_eq!(
        h.client.get_service(&service_id(&h.env)).provider,
        h.provider
    );
}

#[test]
fn register_service_validates_service_id_length_and_charset() {
    let h = setup();

    // Empty string
    let empty = String::from_str(&h.env, "");
    let err = h
        .client
        .try_register_service(&h.provider, &empty, &1_000)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidService);

    // Too long (> 64 chars, 65 bytes)
    let too_long = String::from_str(
        &h.env,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    assert_eq!(too_long.len(), MAX_SERVICE_LEN + 1);
    let err = h
        .client
        .try_register_service(&h.provider, &too_long, &1_000)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidService);

    // Whitespace: spaces-only, leading, trailing, and internal whitespace are
    // all rejected instead of being trimmed.
    for invalid in &["   ", " hello", "trailing ", "hello world", " \t "] {
        let s = String::from_str(&h.env, invalid);
        let err = h
            .client
            .try_register_service(&h.provider, &s, &1_000)
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::InvalidService);
    }

    // Valid id with an internal dash is stored exactly as given.
    let dashed = String::from_str(&h.env, "weather-api");
    let stored = h.client.register_service(&h.provider, &dashed, &100);
    assert_eq!(stored.service, dashed);
    assert_eq!(h.client.get_service(&dashed).service, dashed);

    // Control characters
    for invalid in &["api\nservice", "api\x00null", "api\r\n", "api\tname"] {
        let s = String::from_str(&h.env, invalid);
        let err = h
            .client
            .try_register_service(&h.provider, &s, &1_000)
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::InvalidService);
    }

    // Disallowed punctuation / special characters
    for invalid in &["api/v1", "api:v1", "api@v1", "api#1", "api$"] {
        let s = String::from_str(&h.env, invalid);
        let err = h
            .client
            .try_register_service(&h.provider, &s, &1_000)
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::InvalidService);
    }

    // Valid: 1 char
    let single = String::from_str(&h.env, "a");
    assert_eq!(single.len(), MIN_SERVICE_LEN);
    assert!(h
        .client
        .try_register_service(&h.provider, &single, &100)
        .is_ok());

    // Valid: exactly 64 chars
    let max_len = String::from_str(
        &h.env,
        "abcdefghijklmnopqrstuvwxyz0123456789.ABCDEF-GHIJKLMNOP_QRSTUVWXY",
    );
    assert_eq!(max_len.len(), MAX_SERVICE_LEN);
    assert!(h
        .client
        .try_register_service(&h.provider, &max_len, &100)
        .is_ok());

    // Valid: combination of allowed symbols
    let symbols = String::from_str(&h.env, "my_service-v1.0");
    assert!(h
        .client
        .try_register_service(&h.provider, &symbols, &100)
        .is_ok());
}

#[test]
fn service_id_validation_matches_rule_for_deterministic_inputs() {
    let h = setup();
    let mut state = 0x6a09_e667_f3bc_c909;

    for _ in 0..64 {
        let len = (next_test_random(&mut state) % (MAX_SERVICE_LEN as u64 + 17)) as usize;
        let bytes: std::vec::Vec<u8> = (0..len)
            .map(|_| (next_test_random(&mut state) as u8) & 0x7f)
            .collect();
        let candidate = core::str::from_utf8(&bytes).unwrap();
        assert_service_id_matches_rule(&h, candidate);
    }

    let allowed = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.";
    for _ in 0..16 {
        let len = 1 + (next_test_random(&mut state) % MAX_SERVICE_LEN as u64) as usize;
        let candidate: std::string::String = (0..len)
            .map(|_| allowed[(next_test_random(&mut state) as usize) % allowed.len()] as char)
            .collect();
        assert_service_id_matches_rule(&h, &candidate);
    }

    for len in [
        0,
        MIN_SERVICE_LEN as usize,
        MAX_SERVICE_LEN as usize - 1,
        MAX_SERVICE_LEN as usize,
        MAX_SERVICE_LEN as usize + 1,
    ] {
        let candidate = "a".repeat(len);
        assert_service_id_matches_rule(&h, &candidate);
    }

    for candidate in ["é", "雪", "🙂", "api\nservice", "api\0service", "\u{7f}"] {
        assert_service_id_matches_rule(&h, candidate);
    }
}

#[test]
fn quote_prices_a_batch_of_calls() {
    let h = setup();
    register(&h);
    assert_eq!(h.client.quote(&service_id(&h.env), &3), 3_000);
    let err = h.client.try_quote(&service_id(&h.env), &0).unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidCalls);

    let unknown = String::from_str(&h.env, "nope");
    let err = h.client.try_quote(&unknown, &1).unwrap_err();
    assert_eq!(err.unwrap(), Error::UnknownService);
}

#[test]
fn register_service_caps_the_price_per_call() {
    let h = setup();
    let id = service_id(&h.env);

    // Exactly the cap is accepted.
    let svc = h
        .client
        .register_service(&h.provider, &id, &MAX_PRICE_PER_CALL);
    assert_eq!(svc.price_per_call, MAX_PRICE_PER_CALL);

    // One above the cap, and far above it, are rejected and leave the stored
    // price untouched.
    for price in [MAX_PRICE_PER_CALL + 1, i128::MAX] {
        let err = h
            .client
            .try_register_service(&h.provider, &id, &price)
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::InvalidPrice);
    }
    assert_eq!(h.client.get_service(&id).price_per_call, MAX_PRICE_PER_CALL);
}

#[test]
fn quote_at_the_price_cap_fits_in_i128() {
    // The cap keeps every quote inside i128, so the checked_mul in `quote`
    // can no longer overflow through a registered price.
    let h = setup();
    h.client
        .register_service(&h.provider, &service_id(&h.env), &MAX_PRICE_PER_CALL);
    assert_eq!(
        h.client.quote(&service_id(&h.env), &u32::MAX),
        MAX_PRICE_PER_CALL * u32::MAX as i128
    );
}

#[test]
fn quote_rejects_zero_calls() {
    let h = setup();
    register(&h);
    let err = h.client.try_quote(&service_id(&h.env), &0).unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidCalls);
}

#[test]
fn quote_rejects_zero_calls_before_looking_up_the_service() {
    let h = setup();
    let unknown = String::from_str(&h.env, "nope");
    let err = h.client.try_quote(&unknown, &0).unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidCalls);
}

#[test]
fn quote_rejects_an_unknown_service() {
    let h = setup();
    register(&h);
    let unknown = String::from_str(&h.env, "nope");
    let err = h.client.try_quote(&unknown, &1).unwrap_err();
    assert_eq!(err.unwrap(), Error::UnknownService);
}

#[test]
fn create_lease_escrows_the_full_price() {
    let h = setup();
    register(&h);
    let before = balance(&h, &h.consumer);

    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &100, &3_600);
    assert_eq!(id, 1);
    assert_eq!(balance(&h, &h.consumer), before - 100_000);
    // Funds sit in the contract's escrow until settlement.
    assert_eq!(balance(&h, &h.client.address), 100_000);

    let lease: Lease = h.client.get_lease(&id);
    assert_eq!(lease.consumer, h.consumer);
    assert_eq!(lease.provider, h.provider);
    assert_eq!(lease.calls_limit, 100);
    assert_eq!(lease.calls_used, 0);
    assert_eq!(lease.price_paid, 100_000);
    assert!(lease.active && !lease.settled);
    assert_eq!(h.client.get_config().lease_count, 1);
    assert_eq!(h.client.remaining_calls(&id), 100);

    // A second lease gets a fresh id.
    let id2 = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &2, &60);
    assert_eq!(id2, 2);
}

#[test]
fn create_lease_validates_its_arguments() {
    let h = setup();
    register(&h);

    let err = h
        .client
        .try_create_lease(&h.consumer, &service_id(&h.env), &0, &60)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidCalls);

    let err = h
        .client
        .try_create_lease(&h.consumer, &service_id(&h.env), &10, &0)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidDuration);

    let unknown = String::from_str(&h.env, "nope");
    let err = h
        .client
        .try_create_lease(&h.consumer, &unknown, &10, &60)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::UnknownService);

    h.client
        .set_service_active(&h.provider, &service_id(&h.env), &false);
    let err = h
        .client
        .try_create_lease(&h.consumer, &service_id(&h.env), &10, &60)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::ServiceInactive);
}

#[test]
fn create_lease_enforces_the_minimum_duration() {
    let h = setup();
    register(&h);
    let consumer_before = balance(&h, &h.consumer);

    // One second short of the minimum fails before any token moves.
    let err = h
        .client
        .try_create_lease(
            &h.consumer,
            &service_id(&h.env),
            &10,
            &(MIN_LEASE_DURATION - 1),
        )
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidDuration);
    assert_eq!(balance(&h, &h.consumer), consumer_before);
    assert_eq!(h.client.get_config().lease_count, 0);

    // Exactly the minimum and a long lease both succeed.
    let timestamp = h.env.ledger().timestamp();
    let short = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &MIN_LEASE_DURATION);
    assert_eq!(
        h.client.get_lease(&short).expires_at,
        timestamp + MIN_LEASE_DURATION
    );
    let long = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &(30 * 86_400));
    assert_eq!(
        h.client.get_lease(&long).expires_at,
        timestamp + 30 * 86_400
    );
}

#[test]
fn create_lease_rejects_overflowing_and_excessive_durations() {
    let h = setup();
    register(&h);
    let consumer_before = balance(&h, &h.consumer);
    let escrow_before = balance(&h, &h.client.address);

    // u64::MAX duration
    let err = h
        .client
        .try_create_lease(&h.consumer, &service_id(&h.env), &10, &u64::MAX)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidDuration);

    // u64::MAX - timestamp duration
    let timestamp = h.env.ledger().timestamp();
    let near_overflow = u64::MAX - timestamp;
    let err = h
        .client
        .try_create_lease(&h.consumer, &service_id(&h.env), &10, &near_overflow)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidDuration);

    // Upper bound exceeded (MAX_LEASE_DURATION + 1)
    let err = h
        .client
        .try_create_lease(
            &h.consumer,
            &service_id(&h.env),
            &10,
            &(MAX_LEASE_DURATION + 1),
        )
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidDuration);

    // Verify token balance was not modified (tokens not moved on error)
    assert_eq!(balance(&h, &h.consumer), consumer_before);
    assert_eq!(balance(&h, &h.client.address), escrow_before);
    assert_eq!(h.client.get_config().lease_count, 0);

    // Exactly MAX_LEASE_DURATION succeeds
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &MAX_LEASE_DURATION);
    assert_eq!(id, 1);
    let lease = h.client.get_lease(&id);
    assert_eq!(lease.expires_at, timestamp + MAX_LEASE_DURATION);
    assert_eq!(balance(&h, &h.consumer), consumer_before - 10_000);
}

#[test]
fn create_lease_rejects_the_contract_as_consumer() {
    let h = setup();
    register(&h);
    let escrow_before = balance(&h, &h.client.address);

    let err = h
        .client
        .try_create_lease(&h.client.address, &service_id(&h.env), &10, &60)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidConsumer);
    assert_eq!(balance(&h, &h.client.address), escrow_before);
    assert_eq!(h.client.get_config().lease_count, 0);
}

#[test]
fn create_lease_allows_admin_and_gateway_as_consumers() {
    let h = setup();
    register(&h);
    let sac = StellarAssetClient::new(&h.env, &h.token);
    sac.mint(&h.admin, &10_000);
    sac.mint(&h.gateway, &10_000);

    let id = h
        .client
        .create_lease(&h.admin, &service_id(&h.env), &1, &60);
    assert_eq!(h.client.get_lease(&id).consumer, h.admin);
    let id = h
        .client
        .create_lease(&h.gateway, &service_id(&h.env), &1, &60);
    assert_eq!(h.client.get_lease(&id).consumer, h.gateway);
}

#[test]
fn use_call_accumulates_and_clamps_at_the_limit() {
    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &3_600);

    let lease = h.client.use_call(&id, &3);
    assert_eq!(lease.calls_used, 3);
    assert_eq!(h.client.remaining_calls(&id), 7);

    // Committing beyond the quota clamps instead of overflowing.
    let lease = h.client.use_call(&id, &999);
    assert_eq!(lease.calls_used, 10);
    assert_eq!(h.client.remaining_calls(&id), 0);

    let err = h.client.try_use_call(&id, &0).unwrap_err();
    assert_eq!(err.unwrap(), Error::InvalidCalls);
}

#[test]
fn pause_blocks_new_leases_and_resumes_cleanly() {
    let h = setup();
    register(&h);
    assert!(!h.client.get_config().paused);

    let escrow_before = balance(&h, &h.client.address);
    assert!(h.client.set_paused(&true));
    assert!(h.client.get_config().paused);

    // A paused contract allocates no lease and moves no tokens.
    let consumer_before = balance(&h, &h.consumer);
    let err = h
        .client
        .try_create_lease(&h.consumer, &service_id(&h.env), &10, &60)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::Paused);
    assert_eq!(balance(&h, &h.consumer), consumer_before);
    assert_eq!(balance(&h, &h.client.address), escrow_before);
    assert_eq!(h.client.get_config().lease_count, 0);

    // Resuming needs no other state change.
    assert!(!h.client.set_paused(&false));
    assert!(!h.client.get_config().paused);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
    assert_eq!(id, 1);
}

#[test]
fn existing_leases_stay_usable_revocable_and_settleable_while_paused() {
    let h = setup();
    register(&h);
    let settling = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &4, &60);
    let revocable = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &4, &3_600);

    h.client.set_paused(&true);

    // The gateway can still commit served calls on existing leases.
    let lease = h.client.use_call(&settling, &2);
    assert_eq!(lease.calls_used, 2);
    assert_eq!(h.client.remaining_calls(&settling), 2);

    // The consumer can still revoke and be refunded for unused calls.
    let consumer_before = balance(&h, &h.consumer);
    h.client.revoke(&revocable);
    assert_eq!(balance(&h, &h.consumer), consumer_before + 4_000);
    assert_eq!(balance(&h, &h.client.address), 4_000);

    // Settlement still pays the provider for consumed calls.
    h.env.ledger().with_mut(|li| li.timestamp = 61);
    let settled = h.client.settle(&settling);
    assert!(settled.settled && !settled.active);
    assert_eq!(balance(&h, &h.provider), 2_000);
    assert_eq!(balance(&h, &h.client.address), 0);
}

#[test]
fn pause_and_resume_emit_events() {
    use soroban_sdk::{testutils::Events as _, IntoVal, Symbol, Vec as SVec};

    let h = setup();

    h.client.set_paused(&true);
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                SVec::from_array(
                    &h.env,
                    [
                        Symbol::new(&h.env, "paused").into_val(&h.env),
                        h.admin.clone().into_val(&h.env),
                    ],
                ),
                true.into_val(&h.env),
            )],
        ),
    );

    h.client.set_paused(&false);
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                SVec::from_array(
                    &h.env,
                    [
                        Symbol::new(&h.env, "unpaused").into_val(&h.env),
                        h.admin.clone().into_val(&h.env),
                    ],
                ),
                false.into_val(&h.env),
            )],
        ),
    );
    assert!(!h.client.get_config().paused);
}

#[test]
fn use_call_rejects_unknown_expired_and_settled_leases() {
    let h = setup();
    register(&h);

    let err = h.client.try_use_call(&42, &1).unwrap_err();
    assert_eq!(err.unwrap(), Error::LeaseNotFound);

    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
    h.env.ledger().with_mut(|li| li.timestamp = 61);
    let err = h.client.try_use_call(&id, &1).unwrap_err();
    assert_eq!(err.unwrap(), Error::LeaseExpired);
}

#[test]
fn settle_after_expiry_pays_for_used_calls_and_refunds_the_rest() {
    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
    h.client.use_call(&id, &4);

    // Still running: settlement is refused.
    let err = h.client.try_settle(&id).unwrap_err();
    assert_eq!(err.unwrap(), Error::LeaseNotSettleable);

    h.env.ledger().with_mut(|li| li.timestamp = 120);
    let before_consumer = balance(&h, &h.consumer);
    let lease = h.client.settle(&id);

    // 4 calls at 1_000 each to the provider, 6 calls refunded.
    assert_eq!(balance(&h, &h.provider), 4_000);
    assert_eq!(balance(&h, &h.consumer), before_consumer + 6_000);
    assert_eq!(balance(&h, &h.client.address), 0);
    assert!(lease.settled && !lease.active);

    let err = h.client.try_settle(&id).unwrap_err();
    assert_eq!(err.unwrap(), Error::AlreadySettled);
}

#[test]
fn settle_pays_out_as_soon_as_quota_is_exhausted() {
    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &2, &3_600);
    h.client.use_call(&id, &2);

    h.client.settle(&id);
    assert_eq!(balance(&h, &h.provider), 2_000);
    assert_eq!(balance(&h, &h.client.address), 0);
}

#[test]
fn revoke_refunds_unused_calls_immediately() {
    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &3_600);
    h.client.use_call(&id, &1);

    let before = balance(&h, &h.consumer);
    let lease = h.client.revoke(&id);
    assert_eq!(balance(&h, &h.consumer), before + 9_000);
    // revoke pays the provider for the used call through calculate_payout.
    assert_eq!(balance(&h, &h.provider), 1_000);
    assert_eq!(balance(&h, &h.client.address), 0);
    assert_eq!(h.client.remaining_calls(&id), 0);
    assert!(lease.settled);

    let err = h.client.try_use_call(&id, &1).unwrap_err();
    assert_eq!(err.unwrap(), Error::LeaseInactive);
}

#[test]
fn revoke_expired_lease_fails_before_expiry() {
    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &3_600);
    let err = h.client.try_revoke_expired_lease(&id).unwrap_err();
    assert_eq!(err.unwrap(), Error::LeaseNotSettleable);
}

#[test]
fn revoke_expired_lease_succeeds_after_expiry_with_refund() {
    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &3_600);
    h.client.use_call(&id, &2);

    h.env.ledger().with_mut(|li| li.timestamp = 3_601);

    let before = balance(&h, &h.consumer);
    let lease = h.client.revoke_expired_lease(&id);
    assert_eq!(balance(&h, &h.consumer), before + 8_000);
    assert!(lease.settled);
    assert_eq!(h.client.remaining_calls(&id), 0);
}

#[test]
fn set_service_active_requires_the_registered_provider() {
    let h = setup();
    register(&h);
    let impostor = Address::generate(&h.env);
    let err = h
        .client
        .try_set_service_active(&impostor, &service_id(&h.env), &false)
        .unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);

    let svc = h
        .client
        .set_service_active(&h.provider, &service_id(&h.env), &false);
    assert!(!svc.active);
}

#[test]
fn gateway_can_be_rotated_by_the_admin() {
    let h = setup();
    let next = Address::generate(&h.env);
    h.client.set_gateway(&next);
    assert_eq!(h.client.get_config().gateway, next);
    assert_eq!(h.client.remaining_calls(&1), 0);
}

#[test]
fn set_gateway_rejects_the_admin_address() {
    use soroban_sdk::testutils::Events as _;

    let h = setup();
    let err = h.client.try_set_gateway(&h.admin).unwrap_err();
    assert_eq!(err.unwrap(), Error::SameAdminAndGateway);
    // The failed call published no `gateway` event and changed nothing.
    assert!(h.env.events().all().events().is_empty());
    assert_eq!(h.client.get_config().gateway, h.gateway);
}

#[test]
fn gateway_transfer_is_two_step() {
    let h = setup();
    let next = Address::generate(&h.env);

    h.client.propose_gateway(&next);
    // The proposal alone changes nothing: the nominee has not accepted yet.
    assert_eq!(h.client.get_config().gateway, h.gateway);

    h.client.accept_gateway();
    assert_eq!(h.client.get_config().gateway, next);

    // The pending slot is cleared on accept, so a second accept is rejected.
    let err = h.client.try_accept_gateway().unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);
}

#[test]
fn accept_gateway_without_a_proposal_is_rejected() {
    let h = setup();
    let err = h.client.try_accept_gateway().unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);
}

#[test]
fn proposing_a_new_gateway_requires_the_admin() {
    let h = setup();
    let next = Address::generate(&h.env);
    h.env.mock_auths(&[]);
    let err = h.client.try_propose_gateway(&next).unwrap_err();
    assert!(
        err.is_err(),
        "only the current admin may propose a gateway"
    );
    assert_eq!(h.client.get_config().gateway, h.gateway);
    let err = h.client.try_accept_gateway().unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);
}

#[test]
fn propose_gateway_rejects_the_admin_address() {
    use soroban_sdk::testutils::Events as _;

    let h = setup();
    let err = h.client.try_propose_gateway(&h.admin).unwrap_err();
    assert_eq!(err.unwrap(), Error::SameAdminAndGateway);
    // Nothing was stored and no `gateway_proposed` event was published.
    assert!(h.env.events().all().events().is_empty());
    assert_eq!(h.client.get_config().gateway, h.gateway);
    let err = h.client.try_accept_gateway().unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);
}

#[test]
fn accepting_the_gateway_handover_requires_the_nominee() {
    use soroban_sdk::{testutils::MockAuth, testutils::MockAuthInvoke, IntoVal};

    let h = setup();
    let next = Address::generate(&h.env);
    h.client.propose_gateway(&next);

    // No signatures at all.
    h.env.mock_auths(&[]);
    let err = h.client.try_accept_gateway().unwrap_err();
    assert!(err.is_err(), "the nominee must authorise the handover");
    assert_eq!(h.client.get_config().gateway, h.gateway);

    // A signature from someone other than the nominee for this exact call.
    let attacker = Address::generate(&h.env);
    h.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &h.contract_id,
            fn_name: "accept_gateway",
            args: ().into_val(&h.env),
            sub_invokes: &[],
        },
    }]);
    assert!(h.client.try_accept_gateway().unwrap_err().is_err());
    assert_eq!(h.client.get_config().gateway, h.gateway);

    // The pending proposal survives the failed attempts and still awaits the nominee.
    h.env.mock_all_auths();
    h.client.accept_gateway();
    assert_eq!(h.client.get_config().gateway, next);
}

#[test]
fn proposing_a_new_gateway_overwrites_the_pending_one() {
    let h = setup();
    let first = Address::generate(&h.env);
    let second = Address::generate(&h.env);

    h.client.propose_gateway(&first);
    h.client.propose_gateway(&second);
    h.client.accept_gateway();

    // Only the latest proposal takes effect.
    assert_eq!(h.client.get_config().gateway, second);
    assert_ne!(h.client.get_config().gateway, first);
}

#[test]
fn accept_gateway_rejects_a_nominee_that_became_admin() {
    let h = setup();
    let next = Address::generate(&h.env);

    h.client.propose_gateway(&next);
    h.client.propose_admin(&next);
    h.client.accept_admin();
    assert_eq!(h.client.get_config().admin, next);

    // Accepting now would make the gateway equal to the admin.
    let err = h.client.try_accept_gateway().unwrap_err();
    assert_eq!(err.unwrap(), Error::SameAdminAndGateway);
    assert_eq!(h.client.get_config().gateway, h.gateway);
}

#[test]
fn pending_gateway_uses_instance_storage_like_pending_admin() {
    let h = setup();
    let next = Address::generate(&h.env);

    h.client.propose_gateway(&next);
    let pending: Option<Address> = h.env.as_contract(&h.contract_id, || {
        h.env.storage().instance().get(&crate::DataKey::PendingGateway)
    });
    assert_eq!(pending, Some(next.clone()));

    h.client.accept_gateway();
    let pending: Option<Address> = h.env.as_contract(&h.contract_id, || {
        h.env.storage().instance().get(&crate::DataKey::PendingGateway)
    });
    assert_eq!(pending, None);
    assert_eq!(h.client.get_config().gateway, next);
}

#[test]
fn gateway_transfer_emits_proposal_and_change_events() {
    use soroban_sdk::{testutils::Events as _, IntoVal, Symbol, Vec as SVec};

    let h = setup();
    let next = Address::generate(&h.env);
    h.client.propose_gateway(&next);
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                SVec::from_array(
                    &h.env,
                    [
                        Symbol::new(&h.env, "gateway_proposed").into_val(&h.env),
                        h.admin.clone().into_val(&h.env),
                        next.clone().into_val(&h.env),
                    ],
                ),
                (1u32, h.env.ledger().timestamp()).into_val(&h.env),
            )],
        ),
    );

    h.client.accept_gateway();
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                SVec::from_array(
                    &h.env,
                    [
                        Symbol::new(&h.env, "gateway_changed").into_val(&h.env),
                        next.clone().into_val(&h.env),
                    ],
                ),
                (1u32, h.env.ledger().timestamp()).into_val(&h.env),
            )],
        ),
    );
    assert_eq!(h.client.get_config().gateway, next);
}

#[test]
fn init_rejects_the_same_admin_and_gateway() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let token = Address::generate(&env);
    let contract_id = env.register(KeyleaseCore, ());
    let client = KeyleaseCoreClient::new(&env, &contract_id);
    let err = client.try_init(&admin, &token, &admin).unwrap_err();
    assert_eq!(err.unwrap(), Error::SameAdminAndGateway);
}

/// Negative authorisation coverage.
///
/// `setup()` mocks every signature, so a missing `require_auth` regression is
/// invisible to the happy-path tests above. These cases clear the mock set and
/// assert the *host* rejects the invocation (an auth error, not a contract
/// `Error` variant), which is how a real caller without the right key fails.
mod unauthorised {
    use super::*;

    fn clear_auths(h: &Harness) {
        h.env.mock_auths(&[]);
    }

    #[test]
    fn use_call_requires_the_gateway() {
        let h = setup();
        register(&h);
        let id = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
        clear_auths(&h);

        let err = h.client.try_use_call(&id, &1).unwrap_err();
        assert!(
            err.is_err(),
            "a caller without the gateway key must not commit quota"
        );
        assert_eq!(h.client.remaining_calls(&id), 10);
    }

    #[test]
    fn revoke_requires_the_consumer() {
        let h = setup();
        register(&h);
        let id = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
        h.client.use_call(&id, &1);
        clear_auths(&h);

        let before = balance(&h, &h.consumer);
        let err = h.client.try_revoke(&id).unwrap_err();
        assert!(err.is_err(), "only the consumer may revoke a lease");
        assert_eq!(balance(&h, &h.consumer), before);
        assert!(h.client.get_lease(&id).active);
    }

    #[test]
    fn create_lease_requires_the_consumer() {
        let h = setup();
        register(&h);
        clear_auths(&h);

        let before = balance(&h, &h.consumer);
        let err = h
            .client
            .try_create_lease(&h.consumer, &service_id(&h.env), &10, &60)
            .unwrap_err();
        assert!(err.is_err(), "the consumer must authorise the escrow pull");
        assert_eq!(balance(&h, &h.consumer), before);
        assert_eq!(h.client.get_config().lease_count, 0);
    }

    #[test]
    fn register_service_requires_the_provider() {
        let h = setup();
        clear_auths(&h);

        let err = h
            .client
            .try_register_service(&h.provider, &service_id(&h.env), &1_000)
            .unwrap_err();
        assert!(err.is_err(), "a provider signature is required");
        let err = h.client.try_get_service(&service_id(&h.env)).unwrap_err();
        assert_eq!(err.unwrap(), Error::UnknownService);
    }

    #[test]
    fn set_paused_requires_the_admin() {
        let h = setup();
        clear_auths(&h);

        let err = h.client.try_set_paused(&true).unwrap_err();
        assert!(err.is_err(), "only the admin may pause new leases");
        assert!(!h.client.get_config().paused);
    }

    #[test]
    fn set_gateway_requires_the_admin() {
        let h = setup();
        let next = Address::generate(&h.env);
        clear_auths(&h);

        let err = h.client.try_set_gateway(&next).unwrap_err();
        assert!(err.is_err(), "only the admin may rotate the gateway");
        assert_eq!(h.client.get_config().gateway, h.gateway);
    }

    #[test]
    fn set_service_active_requires_the_provider_signature() {
        let h = setup();
        register(&h);
        let impostor = Address::generate(&h.env);
        clear_auths(&h);

        let err = h
            .client
            .try_set_service_active(&impostor, &service_id(&h.env), &false)
            .unwrap_err();
        assert!(
            err.is_err(),
            "a provider signature is required, not just the address"
        );
        assert!(h.client.get_service(&service_id(&h.env)).active);
    }

    /// `settle` is deliberately permissionless, so it is the one entrypoint
    /// that must keep working without any signature once the lease is
    /// expired.
    #[test]
    fn settle_stays_permissionless() {
        let h = setup();
        register(&h);
        let id = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &2, &60);
        h.client.use_call(&id, &2);
        clear_auths(&h);

        let lease = h.client.settle(&id);
        assert!(lease.settled);
        assert_eq!(balance(&h, &h.provider), 2_000);
    }
}

#[test]
fn reads_extend_the_ttl_of_leases_services_and_config() {
    use crate::{DataKey, EXTEND_TO, MIN_TTL};
    use soroban_sdk::testutils::storage::{Instance, Persistent};

    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &86_400);

    let lease_key = DataKey::Lease(id);
    let service_key = DataKey::Service(service_id(&h.env));

    // Age every entry until it is below the extension threshold but not yet
    // expired, which is the state a long-idle lease reaches in production.
    h.env
        .ledger()
        .with_mut(|li| li.sequence_number += EXTEND_TO - MIN_TTL + 1);

    let lease_ttl = || {
        h.env.as_contract(&h.contract_id, || {
            h.env.storage().persistent().get_ttl(&lease_key)
        })
    };
    let service_ttl = || {
        h.env.as_contract(&h.contract_id, || {
            h.env.storage().persistent().get_ttl(&service_key)
        })
    };
    let config_ttl = || {
        h.env
            .as_contract(&h.contract_id, || h.env.storage().instance().get_ttl())
    };

    assert!(lease_ttl() < MIN_TTL);
    assert!(service_ttl() < MIN_TTL);
    assert!(config_ttl() < MIN_TTL);

    // Plain reads must raise the live-until ledger again.
    h.client.get_lease(&id);
    assert!(lease_ttl() >= MIN_TTL);

    h.client.get_service(&service_id(&h.env));
    assert!(service_ttl() >= MIN_TTL);

    h.client.get_config();
    assert!(config_ttl() >= MIN_TTL);
}

#[test]
fn checking_initialization_avoids_config_deserialization_and_preserves_ttl() {
    use crate::{ensure_initialized, load_config, DataKey, EXTEND_TO, MIN_TTL};
    use soroban_sdk::testutils::storage::Instance;

    let h = setup();
    let measure = |read_config: bool| {
        let mut budget = h.env.budget();
        budget.reset_unlimited();
        h.env.as_contract(&h.contract_id, || {
            if read_config {
                load_config(&h.env).unwrap();
            } else {
                ensure_initialized(&h.env).unwrap();
            }
        });
        h.env.budget().cpu_instruction_cost()
    };

    let config_read_cost = measure(true);
    let initialized_check_cost = measure(false);
    assert!(
        initialized_check_cost < config_read_cost,
        "presence check cost {initialized_check_cost} must be below full Config read cost {config_read_cost}"
    );
    std::println!(
        "config init guard CPU instructions: presence={initialized_check_cost}, full read={config_read_cost}"
    );

    h.env
        .ledger()
        .with_mut(|li| li.sequence_number += EXTEND_TO - MIN_TTL + 1);
    let config_ttl = || {
        h.env
            .as_contract(&h.contract_id, || h.env.storage().instance().get_ttl())
    };
    assert!(config_ttl() < MIN_TTL);
    h.env
        .as_contract(&h.contract_id, || ensure_initialized(&h.env).unwrap());
    assert!(config_ttl() >= MIN_TTL);

    let config: crate::Config = h.env.as_contract(&h.contract_id, || {
        h.env.storage().instance().get(&DataKey::Config).unwrap()
    });
    assert_eq!(config.admin, h.admin);
}

#[test]
fn admin_transfer_is_two_step() {
    let h = setup();
    let next = Address::generate(&h.env);

    h.client.propose_admin(&next);
    // The proposal alone changes nothing: the nominee has not accepted yet.
    assert_eq!(h.client.get_config().admin, h.admin);

    h.client.accept_admin();
    assert_eq!(h.client.get_config().admin, next);

    // The pending slot is cleared on accept, so a second accept is rejected.
    let err = h.client.try_accept_admin().unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);
}

#[test]
fn accept_admin_without_a_proposal_is_rejected() {
    let h = setup();
    let err = h.client.try_accept_admin().unwrap_err();
    assert_eq!(err.unwrap(), Error::Unauthorized);
}

#[test]
fn proposing_a_new_admin_requires_the_current_admin() {
    let h = setup();
    let next = Address::generate(&h.env);
    h.env.mock_auths(&[]);
    let err = h.client.try_propose_admin(&next).unwrap_err();
    assert!(
        err.is_err(),
        "only the current admin may propose a successor"
    );
    assert_eq!(h.client.get_config().admin, h.admin);
}

#[test]
fn accepting_the_handover_requires_the_nominee() {
    let h = setup();
    let next = Address::generate(&h.env);
    h.client.propose_admin(&next);
    h.env.mock_auths(&[]);
    let err = h.client.try_accept_admin().unwrap_err();
    assert!(err.is_err(), "the nominee must authorise the handover");
    assert_eq!(h.client.get_config().admin, h.admin);
}

#[test]
fn admin_transfer_emits_proposal_and_change_events() {
    use soroban_sdk::{testutils::Events as _, IntoVal, Symbol, Vec as SVec};

    let h = setup();
    let next = Address::generate(&h.env);
    h.client.propose_admin(&next);
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                SVec::from_array(
                    &h.env,
                    [
                        Symbol::new(&h.env, "admin_proposed").into_val(&h.env),
                        h.admin.clone().into_val(&h.env),
                        next.clone().into_val(&h.env),
                    ],
                ),
                (1u32, h.env.ledger().timestamp()).into_val(&h.env),
            )],
        ),
    );

    h.client.accept_admin();
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                SVec::from_array(
                    &h.env,
                    [
                        Symbol::new(&h.env, "admin_changed").into_val(&h.env),
                        next.clone().into_val(&h.env),
                    ],
                ),
                (1u32, h.env.ledger().timestamp()).into_val(&h.env),
            )],
        ),
    );
    assert_eq!(h.client.get_config().admin, next);
}

#[test]
fn calls_committed_event_publishes_used_and_remaining() {
    use soroban_sdk::{testutils::Events as _, IntoVal, Symbol, Vec as SVec};

    let h = setup();
    register(&h);
    let id = h
        .client
        .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
    h.client.use_call(&id, &3);

    let topics = || {
        SVec::from_array(
            &h.env,
            [
                Symbol::new(&h.env, "calls_committed").into_val(&h.env),
                h.consumer.clone().into_val(&h.env),
                id.into_val(&h.env),
            ],
        )
    };

    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                topics(),
                (3u32, 7u32).into_val(&h.env)
            )],
        ),
    );

    // Committing past the limit clamps, so the event reports 0 remaining.
    h.client.use_call(&id, &999);
    assert_eq!(
        h.env.events().all(),
        SVec::from_array(
            &h.env,
            [(
                h.client.address.clone(),
                topics(),
                (10u32, 0u32).into_val(&h.env)
            )],
        ),
    );
}

#[test]
fn escrow_survives_many_leases() {
    let h = setup();
    StellarAssetClient::new(&h.env, &h.token).mint(&h.consumer, &10_000_000);
    register(&h);

    let mut total = 0i128;
    for _ in 0..5 {
        h.client
            .create_lease(&h.consumer, &service_id(&h.env), &10, &3_600);
        total += 10_000;
    }
    assert_eq!(balance(&h, &h.client.address), total);
}

/// Service ownership (#69): a service id belongs to whoever registered it.
mod service_ownership {
    use super::*;

    #[test]
    fn another_provider_cannot_take_over_a_service() {
        let h = setup();
        register(&h);
        let before = h.client.get_service(&service_id(&h.env));

        let attacker = Address::generate(&h.env);
        let err = h
            .client
            .try_register_service(&attacker, &service_id(&h.env), &1)
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::Unauthorized);

        // Name, price, provider and status are all untouched.
        let after = h.client.get_service(&service_id(&h.env));
        assert_eq!(after, before);
        assert_eq!(after.provider, h.provider);
        assert_eq!(after.price_per_call, 1_000);
        assert_eq!(after.service, service_id(&h.env));
        assert!(after.active);
    }

    #[test]
    fn a_takeover_attempt_does_not_redirect_new_lease_payouts() {
        let h = setup();
        register(&h);
        let attacker = Address::generate(&h.env);
        let _ = h
            .client
            .try_register_service(&attacker, &service_id(&h.env), &1);

        let id = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &4, &60);
        let lease = h.client.get_lease(&id);
        assert_eq!(lease.provider, h.provider);
        assert_eq!(lease.price_paid, 4_000);

        h.client.use_call(&id, &4);
        h.client.settle(&id);
        assert_eq!(balance(&h, &h.provider), 4_000);
        assert_eq!(balance(&h, &attacker), 0);
    }

    #[test]
    fn the_original_provider_can_still_update_the_price() {
        let h = setup();
        register(&h);
        let svc = h
            .client
            .register_service(&h.provider, &service_id(&h.env), &2_500);
        assert_eq!(svc.provider, h.provider);
        assert_eq!(svc.price_per_call, 2_500);
        assert_eq!(h.client.get_service(&service_id(&h.env)), svc);
        assert_eq!(h.client.quote(&service_id(&h.env), &2), 5_000);
    }

    #[test]
    fn existing_leases_keep_their_provider_and_price_after_a_reprice() {
        let h = setup();
        register(&h);
        let id = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &10, &60);

        h.client
            .register_service(&h.provider, &service_id(&h.env), &9_000);
        let attacker = Address::generate(&h.env);
        let _ = h
            .client
            .try_register_service(&attacker, &service_id(&h.env), &1);

        let lease = h.client.get_lease(&id);
        assert_eq!(lease.provider, h.provider);
        assert_eq!(lease.price_paid, 10_000);

        // Settlement still pays the original provider out of the original escrow.
        h.client.use_call(&id, &5);
        h.env.ledger().with_mut(|li| li.timestamp += 61);
        h.client.settle(&id);
        assert_eq!(balance(&h, &h.provider), 5_000);
        assert_eq!(balance(&h, &attacker), 0);
    }

    #[test]
    fn a_takeover_attempt_requires_the_attackers_auth_first() {
        let h = setup();
        register(&h);
        let attacker = Address::generate(&h.env);
        h.env.mock_auths(&[]);
        let err = h
            .client
            .try_register_service(&attacker, &service_id(&h.env), &1)
            .unwrap_err();
        assert!(err.is_err(), "an unsigned call must fail in the host");
        assert_eq!(
            h.client.get_service(&service_id(&h.env)).provider,
            h.provider
        );
    }
}

/// Per-consumer lease index (#72).
mod consumer_lease_index {
    use super::*;
    use crate::MAX_CONSUMER_LEASES_PAGE;
    use soroban_sdk::{vec, Vec as SVec};

    fn lease_for(h: &Harness, consumer: &Address) -> u64 {
        h.client
            .create_lease(consumer, &service_id(&h.env), &1, &60)
    }

    fn funded(h: &Harness) -> Address {
        let who = Address::generate(&h.env);
        StellarAssetClient::new(&h.env, &h.token).mint(&who, &1_000_000);
        who
    }

    #[test]
    fn an_unknown_consumer_has_an_empty_index() {
        let h = setup();
        let nobody = Address::generate(&h.env);
        assert_eq!(
            h.client.get_consumer_leases(&nobody, &0, &10),
            SVec::new(&h.env)
        );
    }

    #[test]
    fn create_lease_appends_to_the_consumers_index_in_creation_order() {
        let h = setup();
        register(&h);
        let a = lease_for(&h, &h.consumer);
        let b = lease_for(&h, &h.consumer);
        let c = lease_for(&h, &h.consumer);
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &10),
            vec![&h.env, a, b, c]
        );
    }

    #[test]
    fn consumers_have_separate_indexes_that_do_not_leak() {
        let h = setup();
        register(&h);
        let other = funded(&h);

        let a1 = lease_for(&h, &h.consumer);
        let b1 = lease_for(&h, &other);
        let a2 = lease_for(&h, &h.consumer);
        let b2 = lease_for(&h, &other);
        let b3 = lease_for(&h, &other);

        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &10),
            vec![&h.env, a1, a2]
        );
        assert_eq!(
            h.client.get_consumer_leases(&other, &0, &10),
            vec![&h.env, b1, b2, b3]
        );
        for id in h.client.get_consumer_leases(&other, &0, &10).iter() {
            assert_eq!(h.client.get_lease(&id).consumer, other);
        }
    }

    #[test]
    fn pages_walk_the_index_with_an_offset() {
        let h = setup();
        register(&h);
        let ids: std::vec::Vec<u64> = (0..5).map(|_| lease_for(&h, &h.consumer)).collect();

        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &2),
            vec![&h.env, ids[0], ids[1]]
        );
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &2, &2),
            vec![&h.env, ids[2], ids[3]]
        );
        // Last, short page.
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &4, &2),
            vec![&h.env, ids[4]]
        );
        // Exactly at the end and past it.
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &5, &2),
            SVec::new(&h.env)
        );
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &6, &2),
            SVec::new(&h.env)
        );
        assert_eq!(
            h.client
                .get_consumer_leases(&h.consumer, &u32::MAX, &u32::MAX),
            SVec::new(&h.env)
        );
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &u32::MAX, &1),
            SVec::new(&h.env)
        );
        // Zero limit is an empty page, not an error.
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &0),
            SVec::new(&h.env)
        );
        // A page that overruns the end is trimmed to what exists.
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &3, &100),
            vec![&h.env, ids[3], ids[4]]
        );
    }

    #[test]
    fn page_size_is_clamped_to_the_documented_maximum() {
        let h = setup();
        register(&h);
        let total = MAX_CONSUMER_LEASES_PAGE + 2;
        let ids: std::vec::Vec<u64> = (0..total).map(|_| lease_for(&h, &h.consumer)).collect();

        let first = h.client.get_consumer_leases(&h.consumer, &0, &u32::MAX);
        assert_eq!(first.len(), MAX_CONSUMER_LEASES_PAGE);
        assert_eq!(first.get(0), Some(ids[0]));
        assert_eq!(
            first.get(MAX_CONSUMER_LEASES_PAGE - 1),
            Some(ids[(MAX_CONSUMER_LEASES_PAGE - 1) as usize])
        );

        let rest = h
            .client
            .get_consumer_leases(&h.consumer, &first.len(), &u32::MAX);
        assert_eq!(
            rest,
            vec![
                &h.env,
                ids[MAX_CONSUMER_LEASES_PAGE as usize],
                ids[(MAX_CONSUMER_LEASES_PAGE + 1) as usize]
            ]
        );
    }

    /// #282: table-driven pagination bounds over a single seeded index.
    #[test]
    fn pagination_bounds_are_table_driven() {
        let h = setup();
        register(&h);
        let max = MAX_CONSUMER_LEASES_PAGE as usize;
        // More than one full page so clamping is observable.
        let total = max + 3;
        let ids: std::vec::Vec<u64> = (0..total).map(|_| lease_for(&h, &h.consumer)).collect();
        let total_u32 = total as u32;

        // (start, limit, expected slice in ids)
        let cases: std::vec::Vec<(u32, u32, std::ops::Range<usize>)> = std::vec![
            (0, 0, 0..0),                           // zero limit: empty page
            (3, 0, 0..0),                           // zero limit mid-index
            (0, 1, 0..1),                           // single entry
            (0, MAX_CONSUMER_LEASES_PAGE - 1, 0..max - 1), // one below max page size
            (0, MAX_CONSUMER_LEASES_PAGE, 0..max),  // exact max page size
            (0, MAX_CONSUMER_LEASES_PAGE + 1, 0..max), // one over max is clamped
            (0, u32::MAX, 0..max),                  // huge limit is clamped
            (max as u32, MAX_CONSUMER_LEASES_PAGE, max..total), // second page at boundary
            (max as u32, u32::MAX, max..total),     // clamp on second page
            (max as u32 - 1, 2, max - 1..max + 1),  // crosses the page boundary
            (max as u32 - 1, MAX_CONSUMER_LEASES_PAGE, max - 1..total), // trims at end
            (total_u32, MAX_CONSUMER_LEASES_PAGE, total..total), // start at end
            (total_u32 + 1, MAX_CONSUMER_LEASES_PAGE, total..total), // start past end
            (u32::MAX, 1, total..total),            // saturated start+limit
        ];

        for (start, limit, expected_range) in cases {
            let got = h.client.get_consumer_leases(&h.consumer, &start, &limit);
            let got: std::vec::Vec<u64> = got.iter().collect();
            let expected: std::vec::Vec<u64> = ids[expected_range].to_vec();
            assert_eq!(got, expected, "start={start} limit={limit}");
        }
    }

    #[test]
    fn consecutive_pages_are_ordered_and_duplicate_free() {
        let h = setup();
        register(&h);
        let max = MAX_CONSUMER_LEASES_PAGE;
        let total = max + 3;
        let ids: std::vec::Vec<u64> = (0..total).map(|_| lease_for(&h, &h.consumer)).collect();

        // Walk the whole index with several page sizes, including the clamped
        // maximum, and check order plus uniqueness on every page.
        for page_size in [1u32, 7, max, max + 1, u32::MAX] {
            let mut walked = std::vec::Vec::new();
            let mut start = 0u32;
            loop {
                let page = h.client.get_consumer_leases(&h.consumer, &start, &page_size);
                let clamped = page_size.min(max);
                assert!(page.len() <= clamped, "page_size={page_size} start={start}");
                if page.is_empty() {
                    break;
                }
                let page_vec: std::vec::Vec<u64> = page.iter().collect();
                // Strictly ascending ids: sorted and no duplicates.
                assert!(
                    page_vec.windows(2).all(|w| w[0] < w[1]),
                    "page not strictly ordered: page_size={page_size} start={start}"
                );
                walked.extend(page_vec);
                start += page.len();
                if page.len() < clamped {
                    break;
                }
            }
            assert_eq!(walked, ids, "page_size={page_size}");
        }
    }

    #[test]
    fn settled_and_revoked_leases_stay_listed() {
        let h = setup();
        register(&h);
        let settled = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &2, &60);
        let revoked = lease_for(&h, &h.consumer);
        let live = lease_for(&h, &h.consumer);

        h.client.use_call(&settled, &2);
        h.client.settle(&settled);
        h.client.revoke(&revoked);
        assert!(h.client.get_lease(&settled).settled);
        assert!(h.client.get_lease(&revoked).settled);

        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &10),
            vec![&h.env, settled, revoked, live]
        );
    }

    #[test]
    fn a_failed_create_lease_does_not_touch_the_index() {
        let h = setup();
        register(&h);
        let first = lease_for(&h, &h.consumer);
        h.client
            .set_service_active(&h.provider, &service_id(&h.env), &false);
        let err = h
            .client
            .try_create_lease(&h.consumer, &service_id(&h.env), &1, &60)
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::ServiceInactive);
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &10),
            vec![&h.env, first]
        );
    }

    #[test]
    fn index_entries_get_a_ttl_and_reads_extend_it() {
        use crate::{DataKey, EXTEND_TO, MIN_TTL};
        use soroban_sdk::testutils::storage::Persistent;

        let h = setup();
        register(&h);
        let id = lease_for(&h, &h.consumer);
        let count_key = DataKey::ConsumerLeases(h.consumer.clone());
        let entry_key = DataKey::ConsumerLease(h.consumer.clone(), 0);
        let ttl = |key: &DataKey| {
            h.env
                .as_contract(&h.contract_id, || h.env.storage().persistent().get_ttl(key))
        };

        // Written with the same month-long TTL as leases and services.
        assert!(ttl(&count_key) >= MIN_TTL);
        assert!(ttl(&entry_key) >= MIN_TTL);
        let stored: u64 = h.env.as_contract(&h.contract_id, || {
            h.env.storage().persistent().get(&entry_key).unwrap()
        });
        assert_eq!(stored, id);

        h.env
            .ledger()
            .with_mut(|li| li.sequence_number += EXTEND_TO - MIN_TTL + 1);
        assert!(ttl(&count_key) < MIN_TTL);
        assert!(ttl(&entry_key) < MIN_TTL);

        h.client.get_consumer_leases(&h.consumer, &0, &10);
        assert!(ttl(&count_key) >= MIN_TTL);
        assert!(ttl(&entry_key) >= MIN_TTL);
    }
}

/// Provider-specific service index (#274).
mod provider_service_index {
    use super::*;
    use crate::{DataKey, EXTEND_TO, MAX_PROVIDER_SERVICES_PAGE, MIN_TTL};
    use soroban_sdk::{testutils::storage::Persistent, vec, Vec as SVec};

    fn service(env: &Env, id: &str) -> String {
        String::from_str(env, id)
    }

    fn register_service(h: &Harness, provider: &Address, id: &str) {
        h.client
            .register_service(provider, &service(&h.env, id), &1_000);
    }

    #[test]
    fn provider_pages_are_isolated_and_keep_registration_order() {
        let h = setup();
        let other_provider = Address::generate(&h.env);
        register_service(&h, &h.provider, "weather");
        register_service(&h, &other_provider, "billing");
        register_service(&h, &h.provider, "maps");
        // Repricing an existing service must not append a duplicate entry.
        h.client
            .register_service(&h.provider, &service(&h.env, "weather"), &2_000);

        assert_eq!(
            h.client.list_provider_services(&h.provider, &0, &10),
            vec![&h.env, service(&h.env, "weather"), service(&h.env, "maps")]
        );
        assert_eq!(
            h.client.list_provider_services(&other_provider, &0, &10),
            vec![&h.env, service(&h.env, "billing")]
        );
    }

    #[test]
    fn pages_clamp_and_return_empty_for_zero_or_out_of_range_requests() {
        let h = setup();
        for index in 0..=MAX_PROVIDER_SERVICES_PAGE {
            let id = std::format!("service-{index}");
            register_service(&h, &h.provider, &id);
        }

        let first = h.client.list_provider_services(&h.provider, &0, &u32::MAX);
        assert_eq!(first.len(), MAX_PROVIDER_SERVICES_PAGE);
        assert_eq!(first.get(0), Some(service(&h.env, "service-0")));
        assert_eq!(
            first.get(MAX_PROVIDER_SERVICES_PAGE - 1),
            Some(service(
                &h.env,
                &std::format!("service-{}", MAX_PROVIDER_SERVICES_PAGE - 1)
            ))
        );
        assert_eq!(
            h.client
                .list_provider_services(&h.provider, &MAX_PROVIDER_SERVICES_PAGE, &10)
                .len(),
            1
        );
        assert_eq!(
            h.client.list_provider_services(&h.provider, &0, &0),
            SVec::new(&h.env)
        );
        assert_eq!(
            h.client
                .list_provider_services(&h.provider, &(MAX_PROVIDER_SERVICES_PAGE + 1), &10),
            SVec::new(&h.env)
        );
        assert_eq!(
            h.client
                .list_provider_services(&h.provider, &u32::MAX, &u32::MAX),
            SVec::new(&h.env)
        );

        let nobody = Address::generate(&h.env);
        assert_eq!(
            h.client.list_provider_services(&nobody, &0, &10),
            SVec::new(&h.env)
        );
    }

    #[test]
    fn provider_index_entries_receive_and_extend_ttl() {
        let h = setup();
        register_service(&h, &h.provider, "weather");
        let count_key = DataKey::ProviderServices(h.provider.clone());
        let entry_key = DataKey::ProviderService(h.provider.clone(), 0);
        let ttl = |key: &DataKey| {
            h.env
                .as_contract(&h.contract_id, || h.env.storage().persistent().get_ttl(key))
        };

        assert!(ttl(&count_key) >= MIN_TTL);
        assert!(ttl(&entry_key) >= MIN_TTL);

        h.env
            .ledger()
            .with_mut(|li| li.sequence_number += EXTEND_TO - MIN_TTL + 1);
        assert!(ttl(&count_key) < MIN_TTL);
        assert!(ttl(&entry_key) < MIN_TTL);

        h.client.list_provider_services(&h.provider, &0, &10);
        assert!(ttl(&count_key) >= MIN_TTL);
        assert!(ttl(&entry_key) >= MIN_TTL);
    }
}

/// Guarded wasm upgrade (#84).
///
/// `Env::upload` registers a native contract under a wasm hash, and the host
/// then dispatches calls for any instance whose executable is that hash to it.
/// That lets these tests run the real `update_current_contract` host path and
/// then call the *new* code at the *same* address, proving the executable
/// changed while storage and escrow did not. What is not exercised here is a
/// real compiled wasm blob (upload validation, wasm-level storage decoding);
/// see the migration note in the README for the on-chain verification steps.
mod upgrade {
    use super::*;
    use soroban_sdk::{
        testutils::{Events as _, MockAuth, MockAuthInvoke},
        BytesN, IntoVal, Symbol, Vec as SVec,
    };

    /// Stand-in for a future release: reads the current storage layout.
    mod next {
        use crate::{Config, DataKey, Lease, Service};
        use soroban_sdk::{contract, contractimpl, Address, Env, String};

        #[contract]
        pub struct KeyleaseCoreNext;

        #[contractimpl]
        impl KeyleaseCoreNext {
            pub fn version(env: Env) -> String {
                String::from_str(&env, "next")
            }
            pub fn get_config(env: Env) -> Config {
                env.storage().instance().get(&DataKey::Config).unwrap()
            }
            pub fn pending_admin(env: Env) -> Option<Address> {
                env.storage().instance().get(&DataKey::PendingAdmin)
            }
            pub fn get_service(env: Env, service: String) -> Service {
                env.storage()
                    .persistent()
                    .get(&DataKey::Service(service))
                    .unwrap()
            }
            pub fn get_lease(env: Env, id: u64) -> Lease {
                env.storage().persistent().get(&DataKey::Lease(id)).unwrap()
            }
            pub fn consumer_lease_count(env: Env, consumer: Address) -> u32 {
                env.storage()
                    .persistent()
                    .get(&DataKey::ConsumerLeases(consumer))
                    .unwrap_or(0)
            }
        }
    }
    use next::{KeyleaseCoreNext, KeyleaseCoreNextClient};

    #[test]
    fn admin_upgrade_swaps_the_code_and_keeps_address_and_state() {
        let h = setup();
        register(&h);
        let settled = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &2, &60);
        h.client.use_call(&settled, &2);
        h.client.settle(&settled);
        let live = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &10, &3_600);
        h.client.use_call(&live, &3);
        let pending = Address::generate(&h.env);
        h.client.propose_admin(&pending);

        let config_before = h.client.get_config();
        let service_before = h.client.get_service(&service_id(&h.env));
        let live_before = h.client.get_lease(&live);
        let settled_before = h.client.get_lease(&settled);
        let escrow_before = balance(&h, &h.contract_id);

        let new_hash = h.env.upload(KeyleaseCoreNext);
        h.client.upgrade(&new_hash);

        // Same address, new code.
        let next = KeyleaseCoreNextClient::new(&h.env, &h.contract_id);
        assert_eq!(next.address, h.client.address);
        assert_eq!(next.version(), String::from_str(&h.env, "next"));

        // Instance and persistent storage, and the escrow, are unchanged.
        assert_eq!(next.get_config(), config_before);
        assert_eq!(next.pending_admin(), Some(pending));
        assert_eq!(next.get_service(&service_id(&h.env)), service_before);
        assert_eq!(next.get_lease(&live), live_before);
        assert_eq!(next.get_lease(&settled), settled_before);
        assert_eq!(next.consumer_lease_count(&h.consumer), 2);
        assert_eq!(balance(&h, &h.contract_id), escrow_before);
    }

    #[test]
    fn the_full_api_keeps_working_after_an_upgrade_to_a_compatible_release() {
        let h = setup();
        register(&h);
        let before = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &10, &60);
        h.client.use_call(&before, &4);

        let new_hash = h.env.upload(KeyleaseCore);
        h.client.upgrade(&new_hash);

        // The pre-upgrade lease settles against the pre-upgrade escrow.
        h.env.ledger().with_mut(|li| li.timestamp += 61);
        h.client.settle(&before);
        assert_eq!(balance(&h, &h.provider), 4_000);
        assert_eq!(balance(&h, &h.contract_id), 0);

        // New leases continue the same id sequence and consumer index.
        let after = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &1, &60);
        assert_eq!(after, before + 1);
        assert_eq!(
            h.client.get_consumer_leases(&h.consumer, &0, &10),
            soroban_sdk::vec![&h.env, before, after]
        );
        assert_eq!(h.client.get_config().admin, h.admin);
    }

    #[test]
    fn upgrade_emits_contract_updated_with_the_new_hash_and_previous_version() {
        use soroban_sdk::{Map, Val};

        let h = setup();
        let new_hash = h.env.upload(KeyleaseCore);
        h.client.upgrade(&new_hash);

        let mut data: Map<Symbol, Val> = Map::new(&h.env);
        data.set(
            Symbol::new(&h.env, "new_wasm_hash"),
            new_hash.clone().into_val(&h.env),
        );
        data.set(
            Symbol::new(&h.env, "previous_version"),
            String::from_str(&h.env, CONTRACT_VERSION).into_val(&h.env),
        );
        assert_eq!(
            h.env.events().all(),
            SVec::from_array(
                &h.env,
                [(
                    h.client.address.clone(),
                    SVec::from_array(
                        &h.env,
                        [
                            Symbol::new(&h.env, "contract_updated").into_val(&h.env),
                            h.admin.clone().into_val(&h.env),
                        ],
                    ),
                    data.into_val(&h.env),
                )],
            ),
        );
    }

    #[test]
    fn upgrade_requires_the_admin() {
        let h = setup();
        let new_hash = h.env.upload(KeyleaseCoreNext);

        // No signatures at all.
        h.env.mock_auths(&[]);
        assert!(h.client.try_upgrade(&new_hash).unwrap_err().is_err());

        // A signature from someone other than the admin for this exact call.
        let attacker = Address::generate(&h.env);
        h.env.mock_auths(&[MockAuth {
            address: &attacker,
            invoke: &MockAuthInvoke {
                contract: &h.contract_id,
                fn_name: "upgrade",
                args: (new_hash.clone(),).into_val(&h.env),
                sub_invokes: &[],
            },
        }]);
        assert!(h.client.try_upgrade(&new_hash).unwrap_err().is_err());

        // The code was not swapped.
        assert_eq!(
            h.client.version(),
            String::from_str(&h.env, CONTRACT_VERSION)
        );
        assert_eq!(h.client.get_config().admin, h.admin);
    }

    #[test]
    fn upgrade_rejects_a_wasm_hash_that_was_never_uploaded() {
        let h = setup();
        register(&h);
        let unknown = BytesN::from_array(&h.env, &[7u8; 32]);
        assert!(h.client.try_upgrade(&unknown).is_err());
        assert_eq!(
            h.client.version(),
            String::from_str(&h.env, CONTRACT_VERSION)
        );
        assert_eq!(
            h.client.get_service(&service_id(&h.env)).provider,
            h.provider
        );
    }

    #[test]
    fn upgrade_before_init_is_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(KeyleaseCore, ());
        let client = KeyleaseCoreClient::new(&env, &contract_id);
        let new_hash = env.upload(KeyleaseCoreNext);
        let err = client.try_upgrade(&new_hash).unwrap_err();
        assert_eq!(err.unwrap(), Error::NotInitialized);
        assert_eq!(client.version(), String::from_str(&env, CONTRACT_VERSION));
    }

    #[test]
    fn get_leases_returns_empty_and_preserves_mixed_id_order() {
        let h = setup();
        register(&h);
        assert_eq!(h.client.get_leases(&SVec::new(&h.env)), SVec::new(&h.env));

        let first = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &1, &60);
        let second = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &1, &60);
        let result = h
            .client
            .get_leases(&soroban_sdk::vec![&h.env, second, first]);
        let mut iter = result.iter();
        assert_eq!(iter.next().unwrap().id, second);
        assert_eq!(iter.next().unwrap().id, first);
    }

    #[test]
    fn get_leases_returns_lease_not_found_for_a_missing_id() {
        let h = setup();
        register(&h);
        let present = h
            .client
            .create_lease(&h.consumer, &service_id(&h.env), &1, &60);
        let err = h
            .client
            .try_get_leases(&soroban_sdk::vec![&h.env, present, 999_999])
            .unwrap_err();
        assert_eq!(err.unwrap(), Error::LeaseNotFound);
    }

    #[test]
    fn get_leases_rejects_batches_over_the_documented_limit() {
        let h = setup();
        let ids: SVec<u64> =
            (0..=crate::MAX_GET_LEASES_BATCH).fold(SVec::new(&h.env), |mut ids, id| {
                ids.push_back(id as u64);
                ids
            });
        let err = h.client.try_get_leases(&ids).unwrap_err();
        assert_eq!(err.unwrap(), Error::BatchTooLarge);
    }

    #[test]
    fn service_count_is_zero_then_tracks_unique_registrations_atomically() {
        let h = setup();
        assert_eq!(h.client.service_count(), 0);

        h.client.register_service(
            &h.provider,
            &String::from_str(&h.env, "weather-api"),
            &1_000,
        );
        assert_eq!(h.client.service_count(), 1);

        h.client
            .register_service(&h.provider, &String::from_str(&h.env, "maps-api"), &2_000);
        assert_eq!(h.client.service_count(), 2);

        h.client.register_service(
            &h.provider,
            &String::from_str(&h.env, "weather-api"),
            &1_500,
        );
        assert_eq!(h.client.service_count(), 2);
    }
}
