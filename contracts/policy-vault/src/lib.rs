//! Outcome-Gated Self-Funding Agent Vault — Soroban Thin Policy Vault.
//!
//! The on-chain enforcer between x402 Earn (inflow) and MPP Spend (outflow).
//! An agent session key may only move funds inside hard invariants that hold
//! even if every off-chain guardrail is switched off or prompt-injected:
//! payee allowlist, per-transaction cap, rolling-24h cap, minimum reserve
//! floor (drawdown stop), owner kill-switch, session expiry, and an
//! audit-root anchor for the off-chain hash-chained decision log.
#![no_std]

use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, IntoVal, Symbol, Vec,
};

const WINDOW_SECS: u64 = 24 * 60 * 60;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    Paused = 4,
    Expired = 5,
    NotAllowlisted = 6,
    CapExceeded = 7,
    RollingCapExceeded = 8,
    FloorBreached = 9,
    InvalidAmount = 10,
    RouterNotApproved = 11,
    MinOutNotMet = 12,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Owner,
    Agent,
    Paused,
    Expiry,
    PerTxCap,
    RollingCap,
    ReserveToken,
    MinReserveFloor,
    Router,
    Allowlist(Address),
    Spends,
    AuditRoot,
    AuditCount,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub agent: Address,
    pub paused: bool,
    pub expiry: u64,
    pub per_tx_cap: i128,
    pub rolling_cap: i128,
    pub reserve_token: Address,
    pub min_reserve_floor: i128,
    pub router: Option<Address>,
    pub audit_count: u64,
}

#[contractevent]
pub struct SpendEvent {
    #[topic]
    pub to: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
pub struct RebalanceEvent {
    #[topic]
    pub router: Address,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in: i128,
    pub amount_out: i128,
}

#[contractevent]
pub struct PausedEvent {
    pub paused: bool,
}

#[contractevent]
pub struct AuditAnchoredEvent {
    pub root: BytesN<32>,
    pub count: u64,
}

#[contract]
pub struct PolicyVault;

#[contractimpl]
impl PolicyVault {
    #[allow(clippy::too_many_arguments)]
    pub fn initialize(
        env: Env,
        owner: Address,
        agent: Address,
        allowlist: Vec<Address>,
        per_tx_cap: i128,
        rolling_cap: i128,
        reserve_token: Address,
        min_reserve_floor: i128,
        expiry: u64,
        router: Option<Address>,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        if per_tx_cap <= 0 || rolling_cap < per_tx_cap || min_reserve_floor < 0 {
            return Err(Error::InvalidAmount);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Agent, &agent);
        s.set(&DataKey::Paused, &false);
        s.set(&DataKey::Expiry, &expiry);
        s.set(&DataKey::PerTxCap, &per_tx_cap);
        s.set(&DataKey::RollingCap, &rolling_cap);
        s.set(&DataKey::ReserveToken, &reserve_token);
        s.set(&DataKey::MinReserveFloor, &min_reserve_floor);
        s.set(&DataKey::Router, &router);
        s.set(&DataKey::Spends, &Vec::<(u64, i128)>::new(&env));
        s.set(&DataKey::AuditCount, &0u64);
        for payee in allowlist.iter() {
            s.set(&DataKey::Allowlist(payee), &true);
        }
        s.extend_ttl(100_000, 100_000);
        Ok(())
    }

    /// Agent spend (MPP outflow path). Every invariant is checked on-chain;
    /// a rogue agent calling this directly, bypassing all off-chain policy,
    /// still cannot exceed caps, pay a stranger, or breach the reserve floor.
    pub fn spend(
        env: Env,
        caller: Address,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), Error> {
        caller.require_auth();
        Self::require_agent(&env, &caller)?;
        Self::require_live(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !Self::is_allowlisted(env.clone(), to.clone()) {
            return Err(Error::NotAllowlisted);
        }
        Self::check_caps(&env, amount)?;
        if token == Self::reserve_token(&env) {
            let balance = token::Client::new(&env, &token).balance(&env.current_contract_address());
            if balance - amount < Self::min_reserve_floor(&env) {
                return Err(Error::FloorBreached);
            }
        }
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Self::record_spend(&env, amount);
        SpendEvent { to, token, amount }.publish(&env);
        Ok(())
    }

    /// Atomic rebalance through the owner-approved Soroban DEX router.
    /// `min_out` is enforced twice: passed to the router and re-verified
    /// against the vault's actual token_out balance delta in the same tx,
    /// so a lying/misbehaving router reverts the whole rebalance.
    pub fn rebalance(
        env: Env,
        caller: Address,
        router: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_out: i128,
    ) -> Result<i128, Error> {
        caller.require_auth();
        Self::require_agent(&env, &caller)?;
        Self::require_live(&env)?;
        if amount_in <= 0 || min_out <= 0 {
            return Err(Error::InvalidAmount);
        }
        let approved: Option<Address> = env.storage().instance().get(&DataKey::Router).unwrap_or(None);
        if approved.as_ref() != Some(&router) {
            return Err(Error::RouterNotApproved);
        }
        Self::check_caps(&env, amount_in)?;
        let vault = env.current_contract_address();
        let out_client = token::Client::new(&env, &token_out);
        let before = out_client.balance(&vault);
        // Router interface: swap(from, token_in, token_out, amount_in, min_out, to)
        let args = soroban_sdk::vec![
            &env,
            vault.clone().into_val(&env),
            token_in.clone().into_val(&env),
            token_out.clone().into_val(&env),
            amount_in.into_val(&env),
            min_out.into_val(&env),
            vault.clone().into_val(&env),
        ];
        // Authorize exactly this swap (and the router pulling token_in from
        // the vault) as the current contract — nothing broader.
        // The router's own require_auth(vault) is covered by direct-caller
        // invoker auth; the deeper token.transfer(vault -> router) that the
        // router makes must be pre-authorized explicitly, naming the exact
        // contract/function/args — nothing broader.
        env.authorize_as_current_contract(soroban_sdk::vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token_in.clone(),
                    fn_name: Symbol::new(&env, "transfer"),
                    args: soroban_sdk::vec![
                        &env,
                        vault.clone().into_val(&env),
                        router.clone().into_val(&env),
                        amount_in.into_val(&env),
                    ],
                },
                sub_invocations: Vec::new(&env),
            }),
        ]);
        let _reported: i128 = env.invoke_contract(&router, &Symbol::new(&env, "swap"), args);
        let received = out_client.balance(&vault) - before;
        if received < min_out {
            return Err(Error::MinOutNotMet);
        }
        Self::record_spend(&env, amount_in);
        RebalanceEvent { router, token_in, token_out, amount_in, amount_out: received }.publish(&env);
        Ok(received)
    }

    /// Atomic rebalance through the real Soroswap router
    /// (`swap_exact_tokens_for_tokens`). The router calls `to.require_auth()`
    /// (covered: the vault is its direct caller) and then pulls `amount_in`
    /// of token_in from the vault into the first pair one level deeper, so
    /// the vault pre-authorizes exactly that one transfer — same pair, same
    /// amount, nothing broader. `min_out` is enforced by the router AND
    /// re-verified against the vault's token_out balance delta.
    pub fn rebalance_via_soroswap(
        env: Env,
        caller: Address,
        router: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_out: i128,
    ) -> Result<i128, Error> {
        caller.require_auth();
        Self::require_agent(&env, &caller)?;
        Self::require_live(&env)?;
        if amount_in <= 0 || min_out <= 0 {
            return Err(Error::InvalidAmount);
        }
        let approved: Option<Address> = env.storage().instance().get(&DataKey::Router).unwrap_or(None);
        if approved.as_ref() != Some(&router) {
            return Err(Error::RouterNotApproved);
        }
        Self::check_caps(&env, amount_in)?;
        let vault = env.current_contract_address();
        let out_client = token::Client::new(&env, &token_out);
        let before = out_client.balance(&vault);
        // The pair the router will pull token_in into.
        let pair: Address = env.invoke_contract(
            &router,
            &Symbol::new(&env, "router_pair_for"),
            soroban_sdk::vec![&env, token_in.clone().into_val(&env), token_out.clone().into_val(&env)],
        );
        env.authorize_as_current_contract(soroban_sdk::vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token_in.clone(),
                    fn_name: Symbol::new(&env, "transfer"),
                    args: soroban_sdk::vec![
                        &env,
                        vault.clone().into_val(&env),
                        pair.into_val(&env),
                        amount_in.into_val(&env),
                    ],
                },
                sub_invocations: Vec::new(&env),
            }),
        ]);
        let path = soroban_sdk::vec![&env, token_in.clone(), token_out.clone()];
        let deadline = env.ledger().timestamp() + 300;
        let _amounts: Vec<i128> = env.invoke_contract(
            &router,
            &Symbol::new(&env, "swap_exact_tokens_for_tokens"),
            soroban_sdk::vec![
                &env,
                amount_in.into_val(&env),
                min_out.into_val(&env),
                path.into_val(&env),
                vault.clone().into_val(&env),
                deadline.into_val(&env),
            ],
        );
        let received = out_client.balance(&vault) - before;
        if received < min_out {
            return Err(Error::MinOutNotMet);
        }
        Self::record_spend(&env, amount_in);
        RebalanceEvent { router, token_in, token_out, amount_in, amount_out: received }.publish(&env);
        Ok(received)
    }

    /// Owner rescue withdraw. The agent invariants are unchanged — this is
    /// the treasury owner (who funded the vault) recovering funds, e.g. if
    /// the agent session key is lost or the session expires. Owner-only;
    /// the agent can never call it.
    pub fn owner_withdraw(
        env: Env,
        caller: Address,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), Error> {
        caller.require_auth();
        Self::require_owner(&env, &caller)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        SpendEvent { to, token, amount }.publish(&env);
        Ok(())
    }

    /// Owner kill-switch. Pausing blocks spend + rebalance immediately.
    pub fn set_paused(env: Env, caller: Address, paused: bool) -> Result<(), Error> {
        caller.require_auth();
        Self::require_owner(&env, &caller)?;
        env.storage().instance().set(&DataKey::Paused, &paused);
        PausedEvent { paused }.publish(&env);
        Ok(())
    }

    pub fn set_router(env: Env, caller: Address, router: Option<Address>) -> Result<(), Error> {
        caller.require_auth();
        Self::require_owner(&env, &caller)?;
        env.storage().instance().set(&DataKey::Router, &router);
        Ok(())
    }

    pub fn set_allowlist(env: Env, caller: Address, payee: Address, allowed: bool) -> Result<(), Error> {
        caller.require_auth();
        Self::require_owner(&env, &caller)?;
        env.storage().instance().set(&DataKey::Allowlist(payee), &allowed);
        Ok(())
    }

    /// Anchor the head hash of the off-chain hash-chained decision log
    /// (ALLOW and DENY entries alike) so the log cannot be rewritten later.
    pub fn anchor_audit_root(env: Env, caller: Address, root: BytesN<32>) -> Result<u64, Error> {
        caller.require_auth();
        if Self::require_agent(&env, &caller).is_err() && Self::require_owner(&env, &caller).is_err() {
            return Err(Error::Unauthorized);
        }
        let s = env.storage().instance();
        let count: u64 = s.get(&DataKey::AuditCount).unwrap_or(0) + 1;
        s.set(&DataKey::AuditRoot, &root);
        s.set(&DataKey::AuditCount, &count);
        AuditAnchoredEvent { root, count }.publish(&env);
        Ok(count)
    }

    pub fn get_config(env: Env) -> Result<Config, Error> {
        let s = env.storage().instance();
        Ok(Config {
            owner: s.get(&DataKey::Owner).ok_or(Error::NotInitialized)?,
            agent: s.get(&DataKey::Agent).ok_or(Error::NotInitialized)?,
            paused: s.get(&DataKey::Paused).unwrap_or(false),
            expiry: s.get(&DataKey::Expiry).unwrap_or(0),
            per_tx_cap: s.get(&DataKey::PerTxCap).unwrap_or(0),
            rolling_cap: s.get(&DataKey::RollingCap).unwrap_or(0),
            reserve_token: s.get(&DataKey::ReserveToken).ok_or(Error::NotInitialized)?,
            min_reserve_floor: s.get(&DataKey::MinReserveFloor).unwrap_or(0),
            router: s.get(&DataKey::Router).unwrap_or(None),
            audit_count: s.get(&DataKey::AuditCount).unwrap_or(0),
        })
    }

    pub fn is_allowlisted(env: Env, payee: Address) -> bool {
        env.storage().instance().get(&DataKey::Allowlist(payee)).unwrap_or(false)
    }

    pub fn spent_in_window(env: Env) -> i128 {
        let now = env.ledger().timestamp();
        Self::spends(&env).iter().filter(|(t, _)| now.saturating_sub(*t) < WINDOW_SECS).map(|(_, a)| a).sum()
    }

    pub fn audit_root(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::AuditRoot)
    }

    // ---- internal helpers ----

    fn spends(env: &Env) -> Vec<(u64, i128)> {
        env.storage().instance().get(&DataKey::Spends).unwrap_or_else(|| Vec::new(env))
    }

    fn reserve_token(env: &Env) -> Address {
        env.storage().instance().get(&DataKey::ReserveToken).unwrap()
    }

    fn min_reserve_floor(env: &Env) -> i128 {
        env.storage().instance().get(&DataKey::MinReserveFloor).unwrap_or(0)
    }

    fn require_agent(env: &Env, caller: &Address) -> Result<(), Error> {
        let agent: Address = env.storage().instance().get(&DataKey::Agent).ok_or(Error::NotInitialized)?;
        if *caller != agent { Err(Error::Unauthorized) } else { Ok(()) }
    }

    fn require_owner(env: &Env, caller: &Address) -> Result<(), Error> {
        let owner: Address = env.storage().instance().get(&DataKey::Owner).ok_or(Error::NotInitialized)?;
        if *caller != owner { Err(Error::Unauthorized) } else { Ok(()) }
    }

    fn require_live(env: &Env) -> Result<(), Error> {
        let s = env.storage().instance();
        if s.get::<_, bool>(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::Paused);
        }
        let expiry: u64 = s.get(&DataKey::Expiry).unwrap_or(0);
        if env.ledger().timestamp() > expiry {
            return Err(Error::Expired);
        }
        Ok(())
    }

    fn check_caps(env: &Env, amount: i128) -> Result<(), Error> {
        let s = env.storage().instance();
        let per_tx: i128 = s.get(&DataKey::PerTxCap).unwrap_or(0);
        if amount > per_tx {
            return Err(Error::CapExceeded);
        }
        let rolling: i128 = s.get(&DataKey::RollingCap).unwrap_or(0);
        if Self::spent_in_window(env.clone()) + amount > rolling {
            return Err(Error::RollingCapExceeded);
        }
        Ok(())
    }

    fn record_spend(env: &Env, amount: i128) {
        let now = env.ledger().timestamp();
        let mut kept = Vec::new(env);
        for (t, a) in Self::spends(env).iter() {
            if now.saturating_sub(t) < WINDOW_SECS {
                kept.push_back((t, a));
            }
        }
        kept.push_back((now, amount));
        env.storage().instance().set(&DataKey::Spends, &kept);
    }
}

#[cfg(test)]
mod test;
