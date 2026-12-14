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
fn audit_root_anchors_and_counts() {
    let f = setup(1_000, 100);
    let root = BytesN::from_array(&f.env, &[7u8; 32]);
    assert_eq!(f.client.anchor_audit_root(&f.agent, &root), 1);
    assert_eq!(f.client.audit_root(), Some(root));
    let res = f.client.try_anchor_audit_root(&f.stranger, &BytesN::from_array(&f.env, &[9u8; 32]));
    assert_eq!(res, Err(Ok(Error::Unauthorized)));
}
