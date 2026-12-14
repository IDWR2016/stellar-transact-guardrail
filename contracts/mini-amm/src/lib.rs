//! Minimal constant-product AMM (x*y=k, 0.3% fee).
//!
//! Fallback rebalance venue for the Policy Vault when no approved Soroban
//! DEX router (Soroswap/Aquarius) is live on testnet. Same swap interface
//! the vault expects from any approved router:
//! `swap(from, token_in, token_out, amount_in, min_out, to) -> amount_out`.
//! The vault's `set_router` can point at a production router later without
//! changing vault code.
#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, token, Address, Env};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    InvalidAmount = 4,
    UnknownToken = 5,
    InsufficientLiquidity = 6,
    MinOutNotMet = 7,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Owner,
    TokenA,
    TokenB,
    ReserveA,
    ReserveB,
}

#[contract]
pub struct MiniAmm;

#[contractimpl]
impl MiniAmm {
    pub fn initialize(env: Env, owner: Address, token_a: Address, token_b: Address) -> Result<(), Error> {
        let s = env.storage().instance();
        if s.has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::TokenA, &token_a);
        s.set(&DataKey::TokenB, &token_b);
        s.set(&DataKey::ReserveA, &0i128);
        s.set(&DataKey::ReserveB, &0i128);
        s.extend_ttl(100_000, 100_000);
        Ok(())
    }

    /// Owner seeds both sides of the pool.
    pub fn seed(env: Env, caller: Address, amount_a: i128, amount_b: i128) -> Result<(), Error> {
        caller.require_auth();
        let s = env.storage().instance();
        let owner: Address = s.get(&DataKey::Owner).ok_or(Error::NotInitialized)?;
        if caller != owner {
            return Err(Error::Unauthorized);
        }
        if amount_a <= 0 || amount_b <= 0 {
            return Err(Error::InvalidAmount);
        }
        let amm = env.current_contract_address();
        token::Client::new(&env, &Self::token_a(&env)).transfer(&caller, &amm, &amount_a);
        token::Client::new(&env, &Self::token_b(&env)).transfer(&caller, &amm, &amount_b);
        s.set(&DataKey::ReserveA, &(Self::reserve_a(&env) + amount_a));
        s.set(&DataKey::ReserveB, &(Self::reserve_b(&env) + amount_b));
        Ok(())
    }

    pub fn swap(
        env: Env,
        from: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_out: i128,
        to: Address,
    ) -> Result<i128, Error> {
        from.require_auth();
        if amount_in <= 0 || min_out <= 0 {
            return Err(Error::InvalidAmount);
        }
        let (reserve_in, reserve_out, in_is_a) = if token_in == Self::token_a(&env) && token_out == Self::token_b(&env) {
            (Self::reserve_a(&env), Self::reserve_b(&env), true)
        } else if token_in == Self::token_b(&env) && token_out == Self::token_a(&env) {
            (Self::reserve_b(&env), Self::reserve_a(&env), false)
        } else {
            return Err(Error::UnknownToken);
        };
        if reserve_in <= 0 || reserve_out <= 0 {
            return Err(Error::InsufficientLiquidity);
        }
        // amount_out = reserve_out * (amount_in*997) / (reserve_in*1000 + amount_in*997)
        let in_with_fee = amount_in * 997;
        let amount_out = reserve_out * in_with_fee / (reserve_in * 1000 + in_with_fee);
        if amount_out < min_out {
            return Err(Error::MinOutNotMet);
        }
        let amm = env.current_contract_address();
        token::Client::new(&env, &token_in).transfer(&from, &amm, &amount_in);
        token::Client::new(&env, &token_out).transfer(&amm, &to, &amount_out);
        let s = env.storage().instance();
        if in_is_a {
            s.set(&DataKey::ReserveA, &(reserve_in + amount_in));
            s.set(&DataKey::ReserveB, &(reserve_out - amount_out));
        } else {
            s.set(&DataKey::ReserveB, &(reserve_in + amount_in));
            s.set(&DataKey::ReserveA, &(reserve_out - amount_out));
        }
        Ok(amount_out)
    }

    pub fn get_reserves(env: Env) -> (i128, i128) {
        (Self::reserve_a(&env), Self::reserve_b(&env))
    }

    fn token_a(env: &Env) -> Address {
        env.storage().instance().get(&DataKey::TokenA).unwrap()
    }
    fn token_b(env: &Env) -> Address {
        env.storage().instance().get(&DataKey::TokenB).unwrap()
    }
    fn reserve_a(env: &Env) -> i128 {
        env.storage().instance().get(&DataKey::ReserveA).unwrap_or(0)
    }
    fn reserve_b(env: &Env) -> i128 {
        env.storage().instance().get(&DataKey::ReserveB).unwrap_or(0)
    }
}

#[cfg(test)]
mod test;
