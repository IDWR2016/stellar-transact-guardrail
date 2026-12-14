use super::*;
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Env};

#[test]
fn seed_and_swap_constant_product() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let trader = Address::generate(&env);
    let sac_a = env.register_stellar_asset_contract_v2(owner.clone());
    let sac_b = env.register_stellar_asset_contract_v2(owner.clone());
    let (token_a, token_b) = (sac_a.address(), sac_b.address());
    let amm_id = env.register(MiniAmm, ());
    let client = MiniAmmClient::new(&env, &amm_id);
    client.initialize(&owner, &token_a, &token_b);
    token::StellarAssetClient::new(&env, &token_a).mint(&owner, &10_000);
    token::StellarAssetClient::new(&env, &token_b).mint(&owner, &10_000);
    client.seed(&owner, &1_000, &1_000);
    token::StellarAssetClient::new(&env, &token_a).mint(&trader, &100);
    // 100 in against 1000/1000 -> ~90.66 out after 0.3% fee
    let out = client.swap(&trader, &token_a, &token_b, &100, &90, &trader);
    assert_eq!(out, 90);
    assert_eq!(client.get_reserves(), (1_100, 910));
}

#[test]
fn swap_below_min_out_reverts() {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let trader = Address::generate(&env);
    let sac_a = env.register_stellar_asset_contract_v2(owner.clone());
    let sac_b = env.register_stellar_asset_contract_v2(owner.clone());
    let (token_a, token_b) = (sac_a.address(), sac_b.address());
    let amm_id = env.register(MiniAmm, ());
    let client = MiniAmmClient::new(&env, &amm_id);
    client.initialize(&owner, &token_a, &token_b);
    token::StellarAssetClient::new(&env, &token_a).mint(&owner, &10_000);
    token::StellarAssetClient::new(&env, &token_b).mint(&owner, &10_000);
    client.seed(&owner, &1_000, &1_000);
    token::StellarAssetClient::new(&env, &token_a).mint(&trader, &100);
    let res = client.try_swap(&trader, &token_a, &token_b, &100, &95, &trader);
    assert_eq!(res, Err(Ok(Error::MinOutNotMet)));
}
