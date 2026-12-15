use super::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{vec, Address, Env};

struct Fixture {
    env: Env,
    client: PolicyVaultClient<'static>,
    token: Address,
    owner: Address,
    agent: Address,
    payee: Address,
    stranger: Address,
}

fn setup(vault_balance: i128, floor: i128) -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let payee = Address::generate(&env);
    let stranger = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let token = sac.address();
    let vault_id = env.register(PolicyVault, ());
    let client = PolicyVaultClient::new(&env, &vault_id);
    client.initialize(
        &owner,
        &agent,
        &vec![&env, payee.clone()],
        &50,          // per-tx cap
        &80,          // rolling 24h cap
        &token,       // reserve token
        &floor,       // min reserve floor
        &2_000_000,   // expiry
        &None,
    );
    token::StellarAssetClient::new(&env, &token).mint(&vault_id, &vault_balance);
    Fixture { env, client, token, owner, agent, payee, stranger }
}

#[test]
fn spend_allowlisted_within_caps_succeeds() {
    let f = setup(1_000, 100);
    f.client.spend(&f.agent, &f.token, &f.payee, &40);
    assert_eq!(f.client.spent_in_window(), 40);
    assert_eq!(token::Client::new(&f.env, &f.token).balance(&f.payee), 40);
}

#[test]
fn rogue_over_per_tx_cap_reverts() {
    let f = setup(1_000, 100);
    let res = f.client.try_spend(&f.agent, &f.token, &f.payee, &51);
    assert_eq!(res, Err(Ok(Error::CapExceeded)));
}

#[test]
fn rogue_non_allowlisted_payee_reverts() {
    let f = setup(1_000, 100);
    let res = f.client.try_spend(&f.agent, &f.token, &f.stranger, &10);
    assert_eq!(res, Err(Ok(Error::NotAllowlisted)));
}

#[test]
fn rolling_24h_cap_reverts() {
    let f = setup(1_000, 100);
    f.client.spend(&f.agent, &f.token, &f.payee, &50);
    let res = f.client.try_spend(&f.agent, &f.token, &f.payee, &31);
    assert_eq!(res, Err(Ok(Error::RollingCapExceeded)));
}

#[test]
fn reserve_floor_breach_reverts() {
    let f = setup(120, 100);
    let res = f.client.try_spend(&f.agent, &f.token, &f.payee, &30);
    assert_eq!(res, Err(Ok(Error::FloorBreached)));
}

#[test]
fn kill_switch_pause_blocks_then_unpause_restores() {
    let f = setup(1_000, 100);
    f.client.set_paused(&f.owner, &true);
    let res = f.client.try_spend(&f.agent, &f.token, &f.payee, &10);
    assert_eq!(res, Err(Ok(Error::Paused)));
    f.client.set_paused(&f.owner, &false);
    f.client.spend(&f.agent, &f.token, &f.payee, &10);
}

#[test]
fn expired_session_reverts() {
    let f = setup(1_000, 100);
    f.env.ledger().with_mut(|l| l.timestamp = 2_000_001);
    let res = f.client.try_spend(&f.agent, &f.token, &f.payee, &10);
    assert_eq!(res, Err(Ok(Error::Expired)));
}

#[test]
fn non_agent_caller_is_unauthorized() {
    let f = setup(1_000, 100);
    let res = f.client.try_spend(&f.stranger, &f.token, &f.payee, &10);
    assert_eq!(res, Err(Ok(Error::Unauthorized)));
}

#[test]
fn non_owner_cannot_pause() {
    let f = setup(1_000, 100);
    let res = f.client.try_set_paused(&f.agent, &true);
    assert_eq!(res, Err(Ok(Error::Unauthorized)));
}

#[test]
fn unapproved_router_reverts() {
    let f = setup(1_000, 100);
    let router = Address::generate(&f.env);
    let res = f.client.try_rebalance(&f.agent, &router, &f.token, &f.token, &10, &1);
    assert_eq!(res, Err(Ok(Error::RouterNotApproved)));
}

#[test]
fn owner_withdraw_owner_only() {
    let f = setup(1_000, 100);
    let res = f.client.try_owner_withdraw(&f.agent, &f.token, &f.agent, &10);
    assert_eq!(res, Err(Ok(Error::Unauthorized)));
    f.client.owner_withdraw(&f.owner, &f.token, &f.owner, &10);
    assert_eq!(token::Client::new(&f.env, &f.token).balance(&f.owner), 10);
}

// Mock Soroswap router: pulls amount_in of token_in from `to` (itself is the
// "pair") and pays out 2x in token_out from its own balance.
#[contract]
struct MockSoroswapRouter;

#[contractimpl]
impl MockSoroswapRouter {
    pub fn initialize(env: Env, token_in: Address, token_out: Address) {
        env.storage().instance().set(&Symbol::new(&env, "tin"), &token_in);
        env.storage().instance().set(&Symbol::new(&env, "tout"), &token_out);
    }
    pub fn router_pair_for(env: Env, _a: Address, _b: Address) -> Address {
        env.current_contract_address()
    }
    pub fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        _path: Vec<Address>,
        to: Address,
        _deadline: u64,
    ) -> Vec<i128> {
        to.require_auth();
        let tin: Address = env.storage().instance().get(&Symbol::new(&env, "tin")).unwrap();
        let tout: Address = env.storage().instance().get(&Symbol::new(&env, "tout")).unwrap();
        let me = env.current_contract_address();
        token::Client::new(&env, &tin).transfer(&to, &me, &amount_in);
        let out = amount_in * 2;
        assert!(out >= amount_out_min);
        token::Client::new(&env, &tout).transfer(&me, &to, &out);
        soroban_sdk::vec![&env, amount_in, out]
    }
}

#[test]
fn rebalance_via_soroswap_mock_router() {
    let f = setup(1_000, 100);
    let sac2 = f.env.register_stellar_asset_contract_v2(f.owner.clone());
    let token_out = sac2.address();
    let router_id = f.env.register(MockSoroswapRouter, ());
    let router = MockSoroswapRouterClient::new(&f.env, &router_id);
    router.initialize(&f.token, &token_out);
    token::StellarAssetClient::new(&f.env, &token_out).mint(&router_id, &500);
    // Unapproved router reverts before any movement.
    let res = f.client.try_rebalance_via_soroswap(&f.agent, &router_id, &f.token, &token_out, &10, &15);
    assert_eq!(res, Err(Ok(Error::RouterNotApproved)));
    f.client.set_router(&f.owner, &Some(router_id.clone()));
    let received = f.client.rebalance_via_soroswap(&f.agent, &router_id, &f.token, &token_out, &10, &15);
    assert_eq!(received, 20);
    assert_eq!(f.client.spent_in_window(), 10);
}

#[test]
fn audit_root_anchors_and_counts() {
    let f = setup(1_000, 100);
    let root = BytesN::from_array(&f.env, &[7u8; 32]);
    assert_eq!(f.client.anchor_audit_root(&f.agent, &root), 1);
    assert_eq!(f.client.audit_root(), Some(root));
    let res = f.client.try_anchor_audit_root(&f.stranger, &BytesN::from_array(&f.env, &[9u8; 32]));
    assert_eq!(res, Err(Ok(Error::Unauthorized)));
}
