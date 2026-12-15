'use strict';

const utils = require('@iobroker/adapter-core');
const crypto = require('node:crypto');
const {BlueLinky} = require('bluelinky');

const Json2iob = require('./lib/json2iob');
const tools = require('./lib/tools');
const Create_tools = require('./lib/create_tools').Create_tools;
const tokenManager = require('./lib/tokenManager');

const adapterIntervals = {}; //halten von allen Intervallen
let request_count = 48; // halbstündig sollte als Standardeinstellung reichen (zu häufige Abfragen entleeren die Batterie spürbar)
const max_request = 400;
let blueLinkyClient;


// slow_charging / fast_charging werden als Instanz-Eigenschaften geführt (siehe constructor)


const POSSIBLE_CHARGE_LIMIT_VALUES = [50, 60, 70, 80, 90, 100];
let create_tools;

/* seat states from bluelinky
1: Unknown
2: Off
3: Low Cool
4: Medium Cool
5: Full Cool
6: Low Heat
7: Medium Heat
8: High Heat
*/


/*
Checks for errors in the API response.
    If an error is found, an exception is raised.
    retCode known values:
    - S: success
    - F: failure
resCode / resMsg known values:
- 0000: no error
- 4002: "Invalid request body - invalid deviceId", relogin will resolve but a bandaid.
- 4004: "wrong credentials or server error"
- 4004: "Duplicate request"
- 4081: "Request timeout"
- 5031: "Unavailable remote control - Service Temporary Unavailable"
- 5091: "Exceeds number of requests"
- 5921: "No Data Found v2 - No Data Found v2"
- 9999: "Undefined Error - Response timeout"
:param response: the API's JSON response
*/


class Bluelink extends utils.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'bluelink',
        });

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.vehiclesDict = {};
        this.batteryState12V = {};
        this.vehicles = [];

        this.json2iob = new Json2iob(this);
        adapterIntervals.evHistoryIntervals = {}; // Dictionary { vin: intervalId }
        this.countError = 0;
        this.slow_charging = 100;
        this.fast_charging = 100;
        this._renewalAttempted = false;
        this._lastTokenCheck = 0;
        this._cciTokenSet = null; // in-memory only - see prepareCciSession()
        this._cciPersistedRefreshToken = null; // last refreshToken written to disk - see persistRotatedCciTokenIfNeeded()
        this._cciRefreshPromise = null;
        this._isUnloading = false;
    }

    async onReady() {
        //first check account settings
        this.setState('info.connection', false, true);
        tokenManager.setLanguage(this.config.language);
        let loginGo = true;

        if (this.config.motor == 'GAS') {
            this.config.evHistory = false;
            this.config.request = 1;
        }

        if (this.config.request < 1 || this.config.request > max_request) {
            this.log.warn(`Request is invalid got to default ${request_count}`);
        } else {
            request_count = this.config.request;
        }

        if (this.config.username == '') {
            this.log.error('Check Settings. No Username set');
            loginGo = false;
        }
        if (this.config.motor == '') {
            this.log.error('Check Settings. Enginetype is not defined ');
            loginGo = false;
        }

        await this.setObjectNotExistsAsync('info.fetchToken', {
            type: 'state',
            common: {
                name: 'Fetch / refresh token manually',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: false,
            },
            native: {},
        });
        this.subscribeStates('info.fetchToken');

        await this.setObjectNotExistsAsync('info.tokenType', {
            type: 'state',
            common: {
                name: 'Active login mode (cci = OneApp workaround, legacy = original flow)',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('info.tokenExpiry', {
            type: 'state',
            common: {
                name: 'Expiry of the current access token (CCS)',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('info.lastTokenRefresh', {
            type: 'state',
            common: {
                name: 'Timestamp of the last successful token refresh/login',
                type: 'number',
                role: 'value.time',
                read: true,
                write: false,
                def: 0,
            },
            native: {},
        });

        // One-time backfill: older installs already have a real lastTokenSaveAt but never
        // had lastLoginDisplay set (field didn't exist yet) - without this it'd stay blank
        // in the admin UI until the next actual token save, even though a login did happen.
        if (!this.config.lastLoginDisplay && this.config.lastTokenSaveAt) {
            const adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            if (adapterObj) {
                adapterObj.native.lastLoginDisplay = new Date(Number(this.config.lastTokenSaveAt)).toISOString();
                await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, adapterObj);
            }
        }

        if (loginGo) {
            await this.ensureRefreshToken();
            await this.login();
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback Completion callback
     */
    onUnload(callback) {
        this._isUnloading = true;
        try {
            clearTimeout(adapterIntervals.readAllStates);
            clearTimeout(adapterIntervals.loginRetryTimeout);
            for (const id of Object.values(adapterIntervals.evHistoryIntervals || {})) {
                clearInterval(id);
            }
            if (blueLinkyClient) {
                blueLinkyClient.removeAllListeners();
            }
            this.log.info('Adapter bluelink cleaned up everything...');
            callback();
        } catch {
            callback();
        }
    }

    async onStateChange(id, state) {
        if (state) {
            // Manual token fetch trigger: write true to info.fetchToken
            if (id.endsWith('.info.fetchToken') && state.val === true && !state.ack) {
                this.setState('info.fetchToken', false, true);
                this.log.info('[fetchToken] Triggered via state info.fetchToken');
                const ok = await this.tryRenewToken();
                if (ok) {
                    this.log.info('[fetchToken] Token fetched and saved — adapter restarting');
                } else {
                    this.log.error('[fetchToken] Failed — check log for details');
                }
                return;
            }

            if (id.indexOf('.control.') === -1) {
                return;
            }
            // Bestätigte States ignorieren (außer charge_limit wo ack explizit geprüft wird)
            const tmpControlCheck = id.split('.')[5] || id.split('.')[4];
            if (state.ack && tmpControlCheck !== 'charge_limit_fast' && tmpControlCheck !== 'charge_limit_slow') {
                return;
            }
            this.log.debug(`New Event for state: ${JSON.stringify(state)}`);
            this.log.debug(`ID: ${JSON.stringify(id)}`);

            let response = '';
            const vin = id.split('.')[2];
            const vehicle = this.vehiclesDict[vin];

            // null-Prüfung: VIN aus State-ID muss bekanntem Fahrzeug entsprechen
            if (!vehicle) {
                this.log.error(`onStateChange: Kein Fahrzeug für VIN ${vin} gefunden`);
                return;
            }

            let tmpControl = id.split('.')[5];

            if (tmpControl == undefined) {  // wenn undefined nimm ebene höher
                tmpControl = id.split('.')[4];
            }

            const force_update_obj = await this.getStateAsync(`${vin}.control.force_update`);

            // null-Prüfung: State existiert möglicherweise noch nicht
            if (!force_update_obj) {
                this.log.warn(`onStateChange: State force_update für ${vin} nicht gefunden`);
                return;
            }
            try {
                switch (tmpControl) {
                    case 'force_checkDriveInfo':
                        this.log.info('force checkDriveInfo ');
                        await this.readStatusVin(vehicle, force_update_obj.val);
                        await this.driveHistory(vehicle);
                        break;
                    case 'lock':
                        this.log.info('Starting lock for vehicle');
                        response = await vehicle.lock();
                        this.log.debug(JSON.stringify(response));
                        break;
                    case 'unlock':
                        this.log.info('Starting unlock for vehicle');
                        response = await vehicle.unlock();
                        this.log.debug(JSON.stringify(response));
                        break;
                    case 'start':
                        this.log.info('Starting clima for vehicle');
                        try {
                            response = await this.startClimate(vehicle, vin);
                            this.log.debug(JSON.stringify(response));
                        } catch (err) {
                            this.log.error(err instanceof Error ? err.message : String(err));
                        }
                        break;
                    case 'stop':
                        this.log.info('Stop clima for vehicle');
                        response = await this.stopClimate(vehicle);
                        this.log.debug(JSON.stringify(response));
                        break;
                    case 'force_refresh_from_server':
                        this.log.info('Forcing refresh from Server');
                        await this.readStatusVin(vehicle, false);
                        this.setState(id, {val: true, ack: true});
                        break;
                    case 'force_refresh_from_car':
                        this.log.info('Forcing refresh from Car');
                        await this.readStatusVin(vehicle, true);
                        await this.forceVehicleLocation(vehicle, vin);
                        this.setState(id, {val: true, ack: true});
                        break;
                    case 'force_refresh':
                        this.log.info('Forcing refresh');
                        await this.readStatusVin(vehicle, force_update_obj.val);
                        break;
                    case 'force_update':
                        if (force_update_obj.val) {
                            this.log.info(`Update method for ${vin} changed to "directly from the car"`);
                        } else {
                            this.log.info(`Update method for ${vin} changed to "from the server"`);
                        }
                        break;
                    case 'force_login':
                        clearTimeout(adapterIntervals.readAllStates);
                        for (const intervalId of Object.values(adapterIntervals.evHistoryIntervals || {})) {
                            clearInterval(intervalId);
                        }
                        adapterIntervals.evHistoryIntervals = {};
                        await this.login();
                        break;
                    case 'charge':
                        this.log.info('Start charging');
                        response = await vehicle.startCharge();
                        this.log.debug(JSON.stringify(response));
                        break;
                    case 'charge_stop':
                        this.log.info('Stop charging');
                        response = await vehicle.stopCharge();
                        this.log.debug(JSON.stringify(response));
                        break;
                    case 'charge_limit_fast':
                    case 'charge_limit_slow':
                        if (!state.ack) {
                            if (!POSSIBLE_CHARGE_LIMIT_VALUES.includes(Number(state.val))) {
                                this.log.error(`Charge target values are limited to ${POSSIBLE_CHARGE_LIMIT_VALUES.join(', ')}`);
                            } else {
                                const charge_option = {fast: this.fast_charging, slow: this.slow_charging};
                                if (tmpControl == 'charge_limit_fast') {
                                    this.log.info('Set new charging options charge_limit_fast');
                                    const charge_limit_slow = await this.getStateAsync(`${vin}.control.charge_limit_slow`);
                                    charge_option.fast = Number(state.val);
                                    charge_option.slow = (charge_limit_slow && typeof charge_limit_slow.val === 'number') ? charge_limit_slow.val : this.slow_charging;
                                }
                                if (tmpControl == 'charge_limit_slow') {
                                    this.log.info('Set new charging options charge_limit_slow');
                                    const charge_limit_fast = await this.getStateAsync(`${vin}.control.charge_limit_fast`);
                                    charge_option.slow = Number(state.val);
                                    charge_option.fast = (charge_limit_fast && typeof charge_limit_fast.val === 'number') ? charge_limit_fast.val : this.fast_charging;
                                }
                                response = await vehicle.setChargeTargets(charge_option);
                                this.log.debug(JSON.stringify(response));
                            }
                        }
                        break;
                    case 'force_location':
                    case 'force_refresh_location':
                        this.log.info(`Forcing vehicle location update for ${vin}`);
                        await this.forceVehicleLocation(vehicle, vin);
                        this.setState(id, {val: true, ack: true});
                        break;

                    default:
                        this.log.error('No command for Control found');
                }
            } catch (err) {
                this.log.error(`Error onStateChange ${err}`);
            }
        }
    }

    /**
     * Encrypt token and persist it to the adapter's native config.
     * Writing native config makes js-controller restart this instance.
     *
     * @param {string} refreshToken Refresh token string
     * @param {string} expiresAt ISO-8601 expiry timestamp
     * @param {{cci?: object}} [extra] CCI token set (see tokenManager.fetchTokenCci) when the
     *                                 token was obtained via the OneApp/CCI flow; omitted for
     *                                 the legacy flow.
     */
    async saveTokenToConfig(refreshToken, expiresAt, extra = {}) {
        if (this._isUnloading) {
            return true;
        }
        const adapterObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
        if (!adapterObj || this._isUnloading) {
            return true;
        }
        adapterObj.native.refreshToken = this.encrypt(refreshToken);
        adapterObj.native.tokenExpiry = expiresAt;
        adapterObj.native.tokenType = extra.cci ? 'cci' : 'legacy';
        adapterObj.native.lastTokenSaveAt = Date.now();
        // tokenExpiry isn't a real server-provided expiry (Hyundai doesn't document one) -
        // it's just our own +180-day scheduling placeholder for ensureRefreshToken()'s
        // proactive-renewal check. Track the real save time separately so the admin UI can
        // show something honest instead of a made-up "valid until" date.
        adapterObj.native.lastLoginDisplay = new Date().toISOString();
        if (extra.cci) {
            adapterObj.native.cciTokenSet = this.encrypt(JSON.stringify(extra.cci));
        }
        await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, adapterObj);
        this.log.info(`[saveTokenToConfig] Token encrypted and saved, valid until ${expiresAt}`);
        return Boolean(adapterObj.common && adapterObj.common.enabled);
    }

    /**
     * Attempt one token renewal. Returns true if a new token was saved (adapter will restart).
     * Never throws — logs errors internally.
     */
    async tryRenewToken() {
        if (!this.config.password || !this.config.username) {
            return false;
        }
        try {
            const result = await tokenManager.fetchToken(
                this.config.brand, this.config.username, this.config.password,
                msg => this.log.debug(msg),
            );
            await this.saveTokenToConfig(result.refreshToken, result.expiresAt, { cci: result.cci });
            this.setState('info.lastTokenRefresh', Date.now(), true);
            return true;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log.error(`Token auto-renewal failed: ${msg}`);
            return false;
        }
    }

    /** On adapter start: renew token if it expires within 14 days. */
    async ensureRefreshToken() {
        const token = this.config.refreshToken || this.config.client_secret || '';
        const expiry = this.config.tokenExpiry || '';
        if (!token || !expiry) {
            return;
        }
        const daysLeft = Math.floor((new Date(expiry).getTime() - Date.now()) / 86400000);
        if (daysLeft > 14) {
            return;
        }
        if (!this.config.password || !this.config.username) {
            this.log.warn(`Token expires in ${daysLeft} days — set password for auto-renewal`);
            return;
        }
        await this.tryRenewToken();
    }

    /**
     * Funktion to login in bluelink / UVO
     */
    async login() {
        try {
            const activeToken = this.config.refreshToken || this.config.client_secret || '';
            // For EU vehicles (Hyundai / Kia), the legacy login endpoint was permanently deprecated
            // and blocked by the IDP. The OneApp/CCI flow MUST always be used for EU.
            const isEurope = this.config.brand === 'hyundai' || this.config.brand === 'kia';
            const isCci = this.config.tokenType === 'cci' ||
                !!this.parseEvccBundle(activeToken) ||
                (!this.config.tokenType && !!activeToken && !/^[A-Z0-9]{48}$/.test(activeToken)) ||
                isEurope;
            this.log.info(`Login to api – token source: ${this.config.refreshToken ? 'refreshToken' : 'client_secret(legacy)'}, tokenLen=${activeToken.length}${isCci ? ' (CCI/CCS mode)' : ''}`);
            this.setState('info.tokenType', isCci ? 'cci' : 'legacy', true);

            let cciPrimed = null;
            if (isCci) {
                cciPrimed = await this.prepareCciSession();
                if (!cciPrimed) {
                    return; // already logged; either scheduled a retry or is restarting after a fresh full login
                }
            }

            const loginOptions = {
                username: this.config.username,
                password: isCci ? '' : activeToken,
                stamp: this.config.stamp,          // eigener Config-Key, nicht client_secret
                pin: this.config.client_secret_pin,
                brand: this.config.brand,
                region: 'EU',
                language: tokenManager.getLanguage(),
                autoLogin: !isCci,
            };

            // @ts-expect-error bluelinky config types expect narrow Brand/EULanguages unions
            blueLinkyClient = new BlueLinky(loginOptions);
            create_tools = new Create_tools(this);

            if (isCci && cciPrimed) {
                // bluelinky has no public API to prime a session or replace its refresh
                // logic; `controller` is TS-private only (bracket access sidesteps that
                // at the type level, same object at runtime - see makeCciRefresher()).
                const nowSec = Math.floor(Date.now() / 1000);
                const ctrl = blueLinkyClient['controller'];
                ctrl.session.accessToken = cciPrimed.accessToken;
                ctrl.session.tokenExpiresAt = nowSec + (cciPrimed.cci.ccsExpiresIn || cciPrimed.cci.expiresIn || 3599) - 60;
                this.setState('info.tokenExpiry', new Date((ctrl.session.tokenExpiresAt + 60) * 1000).toISOString(), true);
                ctrl.refreshAccessToken = this.makeCciRefresher();

                // bluelinky's own login() registers a device ID with the vehicle API as its
                // last step and uses the server-issued one for every later call; skipping
                // login() entirely (the whole point, for CCI sessions) skips that too, so
                // vehicle calls fail with resCode 4002 "Invalid deviceId" unless redone here.
                try {
                    const env = ctrl.environment;
                    ctrl.session.deviceId = await tokenManager.registerDeviceId(
                        env.endpoints.deviceIdURL, env.ccspServiceID, env.ccspApplicationID,
                        env.stamp && env.stamp.result, env.pushType,
                        msg => this.log.debug(msg),
                    );
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    this.log.warn(`[login] CCI device registration failed (${msg}) — falling back to random device identity`);
                    ctrl.session.deviceId = (cciPrimed.cci && cciPrimed.cci.deviceId) || crypto.randomUUID();
                }
            }

            blueLinkyClient.on('ready', async (vehicles) => {
                if (this._isUnloading) {
                    return;
                }
                this.setState('info.connection', true, true);
                // wir haben eine Verbindung und haben Autos
                this.log.info(`${vehicles.length} Vehicles found`);
                this.log.debug(JSON.stringify(vehicles, this.getCircularReplacer()));

                this.vehicles = vehicles;

                for (const vehicle of vehicles) {
                    const vin = vehicle.vehicleConfig.vin;
                    this.vehiclesDict[vin] = vehicle;
                    await this.setObjectNotExistsAsync(vin, {
                        type: 'device',
                        common: {
                            name: vehicle.vehicleConfig.nickname,
                        },
                        native: {},
                    });

                    await create_tools.setControlObjects(vin);
                    await create_tools.setStatusObjects(vin);

                    await this.json2iob.parse(`${vin}.general`, vehicle.vehicleConfig);

                    if (this.config.evHistory && this.config.motor != 'GAS') {
                        try {
                            await this.driveHistory(vehicle);

                            if (this._isUnloading) {
                                return;
                            }
                            adapterIntervals.evHistoryIntervals[vin] = setInterval(async () => {
                                try {
                                    await this.receiveEVInformation(vehicle, false);
                                } catch (err) {
                                    this.log.error(`receiveEVInformation Fehler: ${err}`);
                                }
                            }, 60 * 60 * 1000); // check einmal die stunde nur intern
                        } catch {
                            this.log.error('Error in receiveEVInformation');
                        }
                    }
                    this.setState(`${vin}.error_counter`, 0, true);
                }

                await this.readStatus();

                this.countError = 0;
            });

            blueLinkyClient.on('error', async (err) => {
                if (this._isUnloading) {
                    return;
                }
                this.log.error(err);
                this.log.error('Server is not available or login credentials are wrong');

                // One-shot token renewal on login failure (no loop: flag prevents second attempt
                // within this process). A saved token restarts the adapter though, so a bug that
                // keeps failing AFTER a successful renewal (wrong error, e.g.) would otherwise
                // still loop once per restart - guard against that with a cooldown independent of
                // the per-process flag, since js-controller's own crash-loop protection only kicks
                // in after several restarts, by which point real accounts have been hammered.
                const sinceLastSave = Date.now() - (Number(this.config.lastTokenSaveAt) || 0);
                const cooldownActive = sinceLastSave < 3 * 60 * 1000;
                if (!this._renewalAttempted && this.config.password && !cooldownActive) {
                    this._renewalAttempted = true;
                    const renewed = await this.tryRenewToken();
                    if (renewed) {
                        return;
                    } // adapter restarts automatically with new token
                } else if (cooldownActive) {
                    this.log.error(`[login] Not retrying — last token save was only ${Math.round(sinceLastSave / 1000)}s ago. A fresh token clearly isn't fixing this; check the log instead of restart-looping.`);
                }

                this.log.error('next auto login attempt in 1 hour or restart adapter manual');
                adapterIntervals.loginRetryTimeout = setTimeout(async () => {
                    blueLinkyClient.removeAllListeners();
                    await this.login();
                }, 1000 * 60 * 60);
            });

            if (isCci) {
                // autoLogin:false - bluelinky never calls controller.login() itself (that call
                // is exactly what's broken for CCI tokens), so we drive the same
                // getVehicles()-then-emit sequence its own login() would have done.
                try {
                    const vehicles = await blueLinkyClient.getVehicles();
                    blueLinkyClient.emit('ready', vehicles);
                } catch (err) {
                    blueLinkyClient.emit('error', err);
                }
            }
        } catch (error) {
            this.log.error('Error in login/on function');
            if (typeof error === 'string') {
                this.log.error(error);
            } else if (error instanceof Error) {
                this.log.error(error.message);
            }
        }
    }

    /**
     * Convert an evcc token bundle (JSON from the settings table, key "bluelink-cci.<brand>.<user>")
     * pasted into the Refresh Token field into the adapter's CCI token set.
     *
     * @param {string} value The pasted string value
     * @returns {object|null} Parsed CCI token set or null
     */
    parseEvccBundle(value) {
        if (typeof value !== 'string') {
            return null;
        }
        let text = value.trim().replace(/^\uFEFF/, '');
        // SQLite tools sometimes export the value as a quoted string (JSON-escaped or CSV-style "" doubling)
        if (text.startsWith('"') && text.endsWith('"')) {
            try {
                text = JSON.parse(text);
            } catch {
                text = text.slice(1, -1).replace(/""/g, '"');
            }
        }
        if (!text.startsWith('{')) {
            if (text.length > 100) {
                this.log.warn(`[parseEvccBundle] Refresh Token field is ${text.length} chars long but does not start with "{" (first chars: ${JSON.stringify(text.slice(0, 4))}) - not treated as evcc bundle`);
            }
            return null;
        }
        try {
            const b = JSON.parse(text);
            if (!b.refresh_token || !b.cci_access_token) {
                this.log.warn(`[parseEvccBundle] JSON found in Refresh Token field but required keys are missing (keys: ${Object.keys(b).join(', ')})`);
                return null;
            }
            return {
                accessToken: b.cci_access_token,
                refreshToken: b.refresh_token,
                exchangeableToken: b.exchangeable_token || '',
                exchangeableRefreshToken: b.exchangeable_refresh_token || '',
                nonCcsToken: b.non_ccs_token || '',
                nonCcsRefreshToken: b.non_ccs_refresh_token || '',
                idToken: b.id_token || '',
                expiresIn: 3599,
                ccsExpiresIn: 3600,
                deviceId: b.device_id || '',
            };
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.log.warn(`[parseEvccBundle] Refresh Token field looks like JSON but is invalid: ${msg}`);
            return null;
        }
    }

    /**
     * Get a fresh CCS access token for the CCI/OneApp login path (see tokenManager.js),
     * without going through bluelinky's own (incompatible) refresh/login. Tries a cheap
     * CCI token-refresh using the persisted CCI token set first; only falls back to a
     * full username/password login if that fails (e.g. the persisted CCI refresh token
     * has gone stale). A full login persists a fresh token set via saveTokenToConfig,
     * which restarts this adapter instance - the restarted process then refreshes
     * cleanly from what was just saved.
     *
     * @returns {Promise<{accessToken: string, cci: object}|null>} null means login() should
     *          stop - either a retry was scheduled, or a restart is already underway.
     */
    async prepareCciSession() {
        let cciSet = null;
        let usedPastedBundle = false;
        try {
            const pasted = this.parseEvccBundle(this.config.refreshToken);
            if (pasted) {
                this.log.warn('[prepareCciSession] Using evcc token bundle from the Refresh Token field. evcc and this adapter now share one token set - whichever refreshes first may invalidate the other.');
                cciSet = pasted;
                usedPastedBundle = true;
            } else if (this.config.cciTokenSet) {
                // js-controller already decrypts native fields listed in io-package.json's
                // encryptedNative into this.config.* on adapter start - unlike
                // saveTokenToConfig()'s direct setForeignObjectAsync write, which bypasses
                // that pipeline and has to call this.encrypt() itself.
                cciSet = JSON.parse(this.config.cciTokenSet);
            }
        } catch {
            this.log.warn('[prepareCciSession] Stored CCI token set unreadable — forcing full login');
        }
        // Reflects what's currently on disk, so persistRotatedCciTokenIfNeeded() doesn't
        // immediately re-save (and restart) the very token it just loaded unchanged.
        this._cciPersistedRefreshToken = cciSet ? cciSet.refreshToken : null;

        if (cciSet && cciSet.refreshToken) {
            try {
                const refreshed = await tokenManager.refreshCciToken(this.config.brand, cciSet, msg => this.log.debug(msg));
                this._cciTokenSet = refreshed.cci;
                this.setState('info.lastTokenRefresh', Date.now(), true);
                if (usedPastedBundle) {
                    // Replace the pasted evcc JSON by the adapter's own rotated token set so a restart
                    // doesn't reuse the stale bundle (this restarts the adapter once).
                    const expiresAt = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString();
                    const willRestart = await this.saveTokenToConfig(refreshed.cci.refreshToken, expiresAt, { cci: refreshed.cci });
                    if (willRestart || this._isUnloading) {
                        return null;
                    }
                    this._cciPersistedRefreshToken = refreshed.cci.refreshToken;
                    this.log.info('[prepareCciSession] evcc bundle converted and saved as own token set');
                }
                return refreshed;
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.log.warn(`[prepareCciSession] CCI token refresh failed (${msg}) — falling back to full login`);
            }
        }

        if (!this.config.username || !this.config.password) {
            this.log.error('[prepareCciSession] No valid CCI token and no username/password for a full login');
            this.setState('info.connection', false, true);
            return null;
        }

        try {
            const full = await tokenManager.fetchToken(this.config.brand, this.config.username, this.config.password, msg => this.log.debug(msg), cciSet && cciSet.deviceId);
            const willRestart = await this.saveTokenToConfig(full.refreshToken, full.expiresAt, { cci: full.cci });
            if (willRestart || this._isUnloading) {
                return null;
            }
            if (!full.cci) {
                this.log.info('[prepareCciSession] Obtained a legacy-format token instead — adapter restarts into the legacy flow');
                return null;
            }
            this._cciTokenSet = full.cci;
            this._cciPersistedRefreshToken = full.cci.refreshToken;
            this.setState('info.lastTokenRefresh', Date.now(), true);
            return { accessToken: full.accessToken, cci: full.cci };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log.error(`[prepareCciSession] Full login failed: ${msg}`);
            this.setState('info.connection', false, true);
            adapterIntervals.loginRetryTimeout = setTimeout(async () => {
                await this.login();
            }, 1000 * 60 * 60);
            return null;
        }
    }

    /** Replacement for bluelinky's own controller.refreshAccessToken() when using a CCI/CCS session. */
    makeCciRefresher() {
        return async () => {
            const sess = blueLinkyClient['controller'].session;
            const nowSec = Math.floor(Date.now() / 1000);
            if (nowSec < sess.tokenExpiresAt - 10) {
                return 'Token not expired, no need to refresh';
            }
            if (this._cciRefreshPromise) {
                return await this._cciRefreshPromise;
            }
            this._cciRefreshPromise = (async () => {
                let refreshed;
                try {
                    refreshed = await tokenManager.refreshCciToken(this.config.brand, this._cciTokenSet, msg => this.log.debug(msg));
                    this.log.info('[refreshAccessToken] CCS token refreshed via CCI (kept in memory, not persisted)');
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (!this.config.username || !this.config.password) {
                        throw err;
                    }
                    this.log.warn(`[refreshAccessToken] CCI token refresh failed (${msg}) — falling back to full login in memory`);
                    const full = await tokenManager.fetchToken(
                        this.config.brand,
                        this.config.username,
                        this.config.password,
                        m => this.log.debug(m),
                        this._cciTokenSet && this._cciTokenSet.deviceId,
                    );
                    if (!full.cci) {
                        throw new Error('Full login fallback did not return a CCI token set');
                    }
                    refreshed = { accessToken: full.accessToken, cci: full.cci };
                    this.log.info('[refreshAccessToken] CCS token renewed via full CCI login (kept in memory, not persisted)');
                }
                this._cciTokenSet = refreshed.cci;
                sess.accessToken = refreshed.accessToken;
                sess.tokenExpiresAt = Math.floor(Date.now() / 1000) + (refreshed.cci.ccsExpiresIn || refreshed.cci.expiresIn || 3599) - 60;
                this.setState('info.tokenExpiry', new Date((sess.tokenExpiresAt + 60) * 1000).toISOString(), true);
                this.setState('info.lastTokenRefresh', Date.now(), true);
                return 'Token refreshed';
            })();
            try {
                return await this._cciRefreshPromise;
            } finally {
                this._cciRefreshPromise = null;
            }
        };
    }

    /**
     * Once a day: if the in-memory CCI token set has rotated since the last persist,
     * write it to native config. Hourly in-session refreshes (makeCciRefresher()) stay
     * memory-only on purpose to avoid restarting the adapter every hour, but that means
     * an unplanned crash-restart falls back to whatever refreshToken was last written to
     * disk - if that one's already been rotated away by many hours of in-memory-only
     * refreshes, the restarted process needs a full password login instead of a cheap
     * refresh. Persisting once a day keeps the on-disk copy from going too stale, at the
     * cost of one extra restart per day (same restart saveTokenToConfig always causes).
     */
    async persistRotatedCciTokenIfNeeded() {
        if (!this._cciTokenSet || !this._cciTokenSet.refreshToken) {
            return;
        }
        if (this._cciTokenSet.refreshToken === this._cciPersistedRefreshToken) {
            return; // unchanged since the last persist - no need to restart for nothing
        }
        const expiresAt = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString();
        await this.saveTokenToConfig(this._cciTokenSet.refreshToken, expiresAt, { cci: this._cciTokenSet });
        this._cciPersistedRefreshToken = this._cciTokenSet.refreshToken;
    }

    //read new sates from vehicle
    async readStatus(force = false) {
        //read new verhicle status
        for (const vehicle of this.vehicles) {
            const vin = vehicle.vehicleConfig.vin;
            const force_update_obj = await this.getStateAsync(`${vin}.control.force_update`);
            this.log.debug(`Read new status from api for ${vin}`);
            const batteryControlState12V = await this.getStateAsync(`${vin}.control.batteryControlState12V`);

            // null-Prüfung: States existieren möglicherweise noch nicht beim ersten Start
            if (!force_update_obj) {
                this.log.warn(`State force_update für ${vin} nicht gefunden – überspringe Batterie-Check`);
                await this.readStatusVin(vehicle, false);
                continue;
            }

            if (this.batteryState12V[vin] && batteryControlState12V && typeof batteryControlState12V.val === 'number' && this.batteryState12V[vin] < batteryControlState12V.val && force_update_obj.val) {
                this.log.warn(`Vin${vin} 12V Battery state is low: ${vin} ${this.batteryState12V[vin]}%. Recharge to prevent damage!`);
                if (this.config.protectAgainstDeepDischarge && !force) {
                    this.log.warn('Auto Refresh is disabled, only use force refresh to reenable refresh if you are willing to risk your battery');
                    continue;
                }
            }
            await this.readStatusVin(vehicle, force_update_obj.val);
        }

        // Check token expiry once per day (not on every poll cycle). For CCI accounts
        // this MUST be gated on the persisted lastTokenSaveAt, not the in-memory
        // _lastTokenCheck: that resets to 0 on every restart, and since the CCI token
        // rotates on every single refresh (see prepareCciSession()/makeCciRefresher()),
        // gating on it made this fire on every restart instead of once a day - each
        // firing found a "changed" token, persisted it, and restarted again, an
        // infinite loop (confirmed live against a real account, js-controller's
        // crash-loop protection had to disable the instance).
        const now = Date.now();
        if (this.config.tokenType === 'cci') {
            const sinceLastSave = now - (Number(this.config.lastTokenSaveAt) || 0);
            if (sinceLastSave > 24 * 60 * 60 * 1000) {
                await this.persistRotatedCciTokenIfNeeded();
            }
        } else if (now - this._lastTokenCheck > 24 * 60 * 60 * 1000) {
            this._lastTokenCheck = now;
            await this.ensureRefreshToken();
        }

        //set ne cycle
        if (force) {
            clearTimeout(adapterIntervals.readAllStates);
        }
        if (!this._isUnloading) {
            adapterIntervals.readAllStates = setTimeout(this.readStatus.bind(this), ((24 * 60) / request_count) * 60000);
        }
    }

    // force_update = true Daten vom Auto
    // force_update = false vom server

    async readStatusVin(vehicle, force_update) {
        const vin = vehicle.vehicleConfig.vin;
        let newStatus;
        try {

            if (force_update) {
                this.log.info(`Read new update for ${vin} directly from the car`);
                if (vehicle && vehicle.controller && typeof vehicle.controller.getVehicleHttpService === 'function') {
                    try {
                        const httpService = await vehicle.controller.getVehicleHttpService();
                        const vehicleId = vehicle.vehicleConfig.id;
                        if (vehicle.vehicleConfig.ccuCCS2ProtocolSupport) {
                            this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/ccs2/carstatus to force live status update for ${vin}...`);
                            await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/ccs2/carstatus`, {
                                body: {deviceId: vehicle.controller.session.deviceId}
                            });
                        } else {
                            this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/status to force live status update for ${vin}...`);
                            await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/status`, {
                                body: {deviceId: vehicle.controller.session.deviceId}
                            });
                        }
                    } catch (postErr) {
                        this.log.debug(`POST live status request failed for ${vin}: ${postErr}`);
                    }
                }
            } else {
                this.log.info(`Read new update for ${vin} from the server`);
            }

            try {

                newStatus = await vehicle.fullStatus({
                    refresh: force_update,
                    parsed: true,
                });

                //set all values
                this.log.debug(`Set fullStatus for ${vin}`);
                this.log.debug(`RAW ${JSON.stringify(newStatus)}`);

                // raw data
                await this.json2iob.parse(`${vin}.vehicleStatusRaw`, newStatus);

                if (newStatus.hasOwnProperty('vehicleStatus')) {
                    await create_tools.setVehicleStatusObjects(vin);
                    await this.setNewFullStatus(newStatus, vin);
                } else {
                    // neue struktur ohne auflösung
                    await tools.cleanNotAvailableObjects(this, vin);
                }
                await this.processLocationData(vehicle, vin, newStatus, force_update);
            } catch (error) {
                if (typeof error === 'string') {
                    this.log.error('Error on API-Request fullStatus');
                    this.log.error(error);
                } else {
                    //if(error.source.statusCode == 503) {
                    this.log.info('Error on fullStatus - new try with Status Request');

                    newStatus = await vehicle.status({
                        refresh: force_update,
                        parsed: true,
                    });

                    this.log.debug(`Set Status for ${vin}`);
                    this.log.debug(JSON.stringify(newStatus));

                    await this.json2iob.parse(`${vin}.vehicleStatusRaw`, newStatus);

                    if (newStatus.hasOwnProperty('vehicleStatus')) {
                        await create_tools.setVehicleStatusObjects(vin);
                        await this.setShortStatus(newStatus, vin);
                    } else {
                        // neue struktur ohne auflösung
                        await tools.cleanNotAvailableObjects(this, vin);
                    }
                    await this.processLocationData(vehicle, vin, newStatus, force_update);
                }
            }

            if (newStatus !== undefined) {
                await this.checkOdometer(vin, newStatus);
            }

            //Abfrage war erfolgreich, lösche ErrorCounter
            this.countError = 0;
            this.log.info(`Update for ${vin} successfull`);
            // last update
            this.setState(`${vin}.lastInfoUpdate`, Number(Date.now()), true);

        } catch (error) {
            this.countError += 1;  // add 1

            this.log.error(`Error on API-Request Status, ErrorCount:${this.countError}`);
            if (typeof error === 'string') {
                this.log.error(error);
            } else if (error instanceof Error) {
                this.log.error(error.message);
            }
        }

        this.setState(`${vin}.error_counter`, this.countError, true);

        if (this.countError > this.config.errorCounter) {
            //Error counter over x erros, restart Adapter to fix te API Token
            this.restart();
        }
    }

    extractCoordsFromPayload(obj) {
        if (!obj || typeof obj !== 'object') {
            return null;
        }

        const target = obj.gpsDetail || obj.coord || obj.Coord || obj.GeoCoord || obj.resMsg?.gpsDetail || obj;

        const lat = obj.latitude ?? obj.lat ?? obj.Latitude ??
            target.latitude ?? target.lat ?? target.Latitude ??
            obj.coord?.lat ?? obj.coord?.latitude ?? obj.coord?.Latitude ??
            obj.Coord?.lat ?? obj.Coord?.latitude ?? obj.Coord?.Latitude ??
            obj.GeoCoord?.Latitude ?? obj.GeoCoord?.lat ??
            obj.vehicleLocation?.coord?.lat ?? obj.vehicleLocation?.latitude ?? obj.vehicleLocation?.lat;

        const lon = obj.longitude ?? obj.lon ?? obj.lng ?? obj.Longitude ??
            target.longitude ?? target.lon ?? target.lng ?? target.Longitude ??
            obj.coord?.lon ?? obj.coord?.longitude ?? obj.coord?.Longitude ??
            obj.Coord?.lon ?? obj.Coord?.longitude ?? obj.Coord?.Longitude ??
            obj.GeoCoord?.Longitude ?? obj.GeoCoord?.lon ??
            obj.vehicleLocation?.coord?.lon ?? obj.vehicleLocation?.longitude ?? obj.vehicleLocation?.lon;

        const speedObj = obj.speed ?? obj.Speed ?? target.speed ?? target.Speed;
        const speed = typeof speedObj === 'object' ? (speedObj?.value ?? speedObj?.Value ?? 0) : (speedObj ?? 0);

        if (lat != null && lon != null && !isNaN(Number(lat)) && !isNaN(Number(lon))) {
            const numLat = Number(lat);
            const numLon = Number(lon);
            if (numLat === 0 && numLon === 0) {
                return null;
            }
            return {
                lat: numLat,
                lon: numLon,
                speed: typeof speed === 'number' ? speed : (Number(speed) || 0)
            };
        }
        return null;
    }

    async processLocationData(vehicle, vin, newStatus, force_update) {
        let locationFound = false;
        let coords = null;

        // 1. Query dedicated vehicle.location() endpoint first (same GET /location API endpoint used by official app)
        // Only do this on a forced/live update - a plain server-side (cached) status query must not
        // trigger an additional live location request to the vehicle/backend.
        if (force_update && vehicle && typeof vehicle.location === 'function') {
            try {
                // Short 3s delay to avoid Kia/Hyundai 4004 Duplicate Request rate-limit after fullStatus
                await new Promise(resolve => this.setTimeout(() => resolve(undefined), 3000));
                this.log.debug(`Requesting dedicated vehicle.location() for ${vin}...`);
                const loc = await vehicle.location();
                this.log.debug(`vehicle.location() raw response for ${vin}: ${JSON.stringify(loc)}`);
                const locCoords = this.extractCoordsFromPayload(loc);
                if (locCoords) {
                    coords = locCoords;
                    this.log.debug(`Location obtained from vehicle.location() for ${vin}: lat=${coords.lat}, lon=${coords.lon}`);
                }
            } catch (locErr) {
                this.log.debug(`vehicle.location() API call failed for ${vin}: ${locErr}`);
            }
        }

        // 2. Fallback to status payload if vehicle.location() returned no valid coordinates
        if (!coords && newStatus) {
            if (newStatus.vehicleLocation) {
                coords = this.extractCoordsFromPayload(newStatus.vehicleLocation);
            }
            if (!coords && newStatus.Location) {
                coords = this.extractCoordsFromPayload(newStatus.Location);
            }
            if (!coords && newStatus.gpsDetail) {
                coords = this.extractCoordsFromPayload(newStatus.gpsDetail);
            }
            if (!coords && newStatus.vehicleStatus?.vehicleLocation) {
                coords = this.extractCoordsFromPayload(newStatus.vehicleStatus.vehicleLocation);
            }
            if (!coords && newStatus.vehicleStatus?.location) {
                coords = this.extractCoordsFromPayload(newStatus.vehicleStatus.location);
            }
            if (!coords && newStatus.vehicleStatusInfo?.vehicleStatus?.vehicleLocation) {
                coords = this.extractCoordsFromPayload(newStatus.vehicleStatusInfo.vehicleStatus.vehicleLocation);
            }
            if (!coords && newStatus.ccs2Status?.state?.Vehicle?.Location) {
                coords = this.extractCoordsFromPayload(newStatus.ccs2Status.state.Vehicle.Location);
            }
            if (!coords && newStatus.ccs2Status?.state?.Vehicle?.location) {
                coords = this.extractCoordsFromPayload(newStatus.ccs2Status.state.Vehicle.location);
            }
            if (!coords && newStatus.resMsg?.gpsDetail) {
                coords = this.extractCoordsFromPayload(newStatus.resMsg.gpsDetail);
            }
        }

        if (coords) {
            await tools.setLocation(this, vin, coords.lat, coords.lon, coords.speed);
            locationFound = true;
        } else {
            this.log.warn(`No valid location coordinates could be parsed for ${vin}`);
        }

        return locationFound;
    }

    async forceVehicleLocation(vehicle, vin) {
        try {
            this.log.info(`Requesting live location update from car for ${vin}...`);
            let coords = null;

            if (vehicle && vehicle.controller && typeof vehicle.controller.getVehicleHttpService === 'function') {
                try {
                    const httpService = await vehicle.controller.getVehicleHttpService();
                    const vehicleId = vehicle.vehicleConfig.id;
                    if (vehicle.vehicleConfig.ccuCCS2ProtocolSupport) {
                        this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/ccs2/carstatus to wake up car telematics for ${vin}...`);
                        await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/ccs2/carstatus`, {
                            body: {deviceId: vehicle.controller.session.deviceId}
                        });
                    } else {
                        this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/status to wake up car telematics for ${vin}...`);
                        await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/status`, {
                            body: {deviceId: vehicle.controller.session.deviceId}
                        });
                    }
                } catch (httpErr) {
                    this.log.debug(`Telematics wake-up request failed for ${vin}: ${httpErr}`);
                }
            }

            if (!coords && vehicle && typeof vehicle.location === 'function') {
                const loc = await vehicle.location();
                this.log.debug(`vehicle.location() raw response for ${vin}: ${JSON.stringify(loc)}`);
                coords = this.extractCoordsFromPayload(loc);
            }

            if (!coords) {
                this.log.info(`No valid coords from location API, triggering full force refresh from car for ${vin}...`);
                await this.readStatusVin(vehicle, true);
                return;
            }

            await tools.setLocation(this, vin, coords.lat, coords.lon, coords.speed);
            this.log.info(`Vehicle location updated successfully for ${vin}: lat=${coords.lat}, lon=${coords.lon}`);
        } catch (err) {
            this.log.error(`Error forcing vehicle location update for ${vin}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    async checkOdometer(vin, newStatus) {
        let odometer = 0;

        if (newStatus.hasOwnProperty('Drivetrain')) {
            odometer = newStatus.Drivetrain.Odometer;
        }

        if (newStatus.hasOwnProperty('odometer')) {
            odometer = newStatus.odometer;
            if (odometer.hasOwnProperty('value')) {
                odometer = newStatus.odometer.value;
            }
        }

        if (newStatus.hasOwnProperty('ccs2Status')) {
            if (newStatus.ccs2Status.state.Vehicle.hasOwnProperty('Drivetrain')) {
                odometer = newStatus.ccs2Status.state.Vehicle.Drivetrain.Odometer;
            }
        }

        if (odometer > 0) {
            this.setState(`${vin}.odometer.value`, {val: odometer, ack: true});
        }
    }

    async receiveEVInformation(vehicle, manu) {
        const tickHour = new Date().getHours(); // um 23 uhr daten festschreiben

        if (tickHour == 23 && !manu) {
            this.log.info(`DriveHistory Update for ${vehicle.vehicleConfig.vin}`);
            await this.driveHistory(vehicle);
        }
    }

    async driveHistory(vehicle) {
        try {
            const vin = vehicle.vehicleConfig.vin;

            const driveHistory = await vehicle.driveHistory();

            this.log.debug(`driveHistory ${JSON.stringify(driveHistory)}`);

            if (driveHistory.hasOwnProperty('history')) {
                if (driveHistory.history.length > 0) {
                    this.log.debug(`driveHistory-Data: ${JSON.stringify(driveHistory)}`);
                    await this.setObjectNotExistsAsync(`${vin}.driveHistory`, {
                        type: 'channel',
                        common: {
                            name: 'drive history',
                        },
                        native: {},
                    });

                    await this.json2iob.parse(`${vin}.driveHistory`, driveHistory, {preferedArrayName: 'rawDate'});

                    await this.todayOnly(vin, driveHistory);
                }
            }

            const monthlyReport = await vehicle.monthlyReport();  // die funktion liefert immer 1 monat ab heuitgen datum zurück, warum auch immer
            this.log.debug(`monthlyReport ${JSON.stringify(monthlyReport)}`);

            if (monthlyReport.hasOwnProperty('start')) {
                if (monthlyReport.start != undefined) {
                    await this.setObjectNotExistsAsync(`${vin}.monthlyReport`, {
                        type: 'channel',
                        common: {
                            name: 'monthly report',
                        },
                        native: {},
                    });
                    await this.json2iob.parse(`${vin}.monthlyReport`, monthlyReport);
                }
            }

            if (this.config.motor == 'EV') {
                let tripInfo = await vehicle.tripInfo({
                    year: new Date().getFullYear(),
                    month: new Date().getMonth() + 1,  // getMonth() ist 0-basiert
                    day: new Date().getDate()           // getDay() = Wochentag, getDate() = Tag des Monats
                });

                this.log.debug(`tripInfo ${JSON.stringify(tripInfo)}`);

                if (tripInfo.length > 0) {
                    tripInfo = tripInfo.map(entry => {
                        const {trips, ...rest} = entry; // Destrukturieren, um den `trips`-Knoten zu entfernen
                        return {
                            time: 'today',  // Neues Element einfügen an erster stelle
                            ...rest         // Restliche Eigenschaften hinzufügen
                        };
                    });

                    await this.setObjectNotExistsAsync(`${vin}.tripInfo`, {
                        type: 'channel',
                        common: {
                            name: 'trip information',
                        },
                        native: {},
                    });

                    await this.json2iob.parse(`${vin}.tripInfo`, tripInfo);
                }
            }
        } catch (error) {
            this.log.error('EV History fetching failed');
            if (typeof error === 'string') {
                this.log.error(error);
            } else if (error instanceof Error) {
                this.log.error(error.message);
            }
        }
    }

    async todayOnly(vin, driveHistory) {
        const onlyHistory = driveHistory.history;
        const today = this.getToday();

        if (onlyHistory.length > 0) {
            for (const res of onlyHistory) {
                this.log.debug(`check Today ${today} ${res.rawDate}`);
                if (today == res.rawDate) {          // suche heutiges Datum
                    await this.setObjectNotExistsAsync(`${vin}.driveHistory.today`, {
                        type: 'channel',
                        common: {
                            name: 'today report',
                        },
                        native: {},
                    });
                    this.log.debug(`todayOnly : ${JSON.stringify(res)}`);
                    await this.json2iob.parse(`${vin}.driveHistory.today`, res);
                    break;
                }
            }
        } else {
            this.log.debug('todayOnly no history found');
        }
    }

    getToday() {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = today.getMonth() + 1;
        const dd = today.getDate();

        const ddStr = dd < 10 ? `0${dd}` : String(dd);
        const mmStr = mm < 10 ? `0${mm}` : String(mm);

        return `${yyyy}${mmStr}${ddStr}`;
    }

    //short status
    async setShortStatus(newStatus, vin) {
        try {
            //chassis
            this.setState(`${vin}.vehicleStatus.doorLock`, {val: newStatus.chassis.locked, ack: true});
            this.setState(`${vin}.vehicleStatus.trunkOpen`, {val: newStatus.chassis.trunkOpen, ack: true});
            this.setState(`${vin}.vehicleStatus.hoodOpen`, {val: newStatus.chassis.hoodOpen, ack: true});

            await this.checkDoor(vin, newStatus.chassis.openDoors);

            //climate
            this.setState(`${vin}.vehicleStatus.airCtrlOn`, {val: newStatus.climate.active, ack: true});
            this.setState(`${vin}.vehicleStatus.airTemp`, {
                val: newStatus.climate.temperatureSetpoint,
                ack: true
            });

            let steerWheelHeat = newStatus.climate.steeringwheelHeat;

            if (typeof steerWheelHeat == 'number') {
                steerWheelHeat = steerWheelHeat == 0 ? false : true;
            }

            this.setState(`${vin}.vehicleStatus.steerWheelHeat`, {val: steerWheelHeat, ack: true});

            //Engine

            if (newStatus.engine.hasOwnProperty('batteryChargeHV')) {
                this.setState(`${vin}.vehicleStatus.battery.soc`, {
                    val: newStatus.engine.batteryChargeHV,
                    ack: true
                });
            }

            if (newStatus.engine.hasOwnProperty('charging')) {
                this.setState(`${vin}.vehicleStatus.battery.charge`, {
                    val: newStatus.engine.charging,
                    ack: true
                });
            }

            if (newStatus.engine.hasOwnProperty('batteryCharge12v')) {
                this.setState(`${vin}.vehicleStatus.battery.soc-12V`, {
                    val: newStatus.engine.batteryCharge12v,
                    ack: true
                });
                this.batteryState12V[vin] = newStatus.engine.batteryCharge12v;
            }
        } catch (err) {
            this.log.error(err instanceof Error ? err.stack || err.message : String(err));
        }
    }

    //full status
    async setNewFullStatus(newStatus, vin) {



        try {
            this.setState(`${vin}.vehicleStatus.airCtrlOn`, {
                val: newStatus.vehicleStatus.airCtrlOn,
                ack: true
            });

            if (newStatus.vehicleStatus.hasOwnProperty('airTemp')) {
                this.setState(`${vin}.vehicleStatus.airTemp`, {
                    val: this.getCelsiusFromTempcode(newStatus.vehicleStatus.airTemp.value),
                    ack: true
                });
            }

            if (newStatus.hasOwnProperty('vehicleLocation')) {
                if (newStatus.vehicleLocation != undefined) {

                    await tools.setLocation(this, vin, newStatus.vehicleLocation.coord.lat, newStatus.vehicleLocation.coord.lon, newStatus.vehicleLocation.speed.value);
                }
            }


            //Charge
            if (this.config.motor == 'GAS') {
                this.setState(`${vin}.vehicleStatus.dte`, {
                    val: newStatus.vehicleStatus.dte.value,
                    ack: true
                });
            } else {
                if (newStatus.vehicleStatus.hasOwnProperty('evStatus')) {

                    if (newStatus.vehicleStatus.evStatus.hasOwnProperty('reservChargeInfos') &&
                        newStatus.vehicleStatus.evStatus.reservChargeInfos.hasOwnProperty('targetSOClist') &&
                        newStatus.vehicleStatus.evStatus.reservChargeInfos.targetSOClist.length >= 2) {
                        if (newStatus.vehicleStatus.evStatus.reservChargeInfos.targetSOClist[0].plugType == 1) {
                            //Slow  = 1  -> Index 0 ist slow
                            this.slow_charging = newStatus.vehicleStatus.evStatus.reservChargeInfos.targetSOClist[0].targetSOClevel;
                            this.setState(`${vin}.control.charge_limit_slow`, {
                                val: this.slow_charging,
                                ack: true,
                            });

                            this.fast_charging = newStatus.vehicleStatus.evStatus.reservChargeInfos.targetSOClist[1].targetSOClevel;
                            this.setState(`${vin}.control.charge_limit_fast`, {
                                val: this.fast_charging,
                                ack: true,
                            });

                        } else {
                            //fast  = 0  -> Index 0 ist fast
                            this.slow_charging = newStatus.vehicleStatus.evStatus.reservChargeInfos.targetSOClist[1].targetSOClevel;
                            this.setState(`${vin}.control.charge_limit_slow`, {
                                val: this.slow_charging,
                                ack: true,
                            });

                            this.fast_charging = newStatus.vehicleStatus.evStatus.reservChargeInfos.targetSOClist[0].targetSOClevel;
                            this.setState(`${vin}.control.charge_limit_fast`, {
                                val: this.fast_charging,
                                ack: true,
                            });
                        }
                    }

                    const evStatus = newStatus.vehicleStatus?.evStatus;

                    if (evStatus?.drvDistance && evStatus.drvDistance.length > 0) {
                        const drvDist = evStatus.drvDistance[0];
                        if (drvDist?.rangeByFuel) {
                            if (drvDist.rangeByFuel.totalAvailableRange?.value !== undefined) {
                                this.setState(`${vin}.vehicleStatus.dte`, {
                                    val: drvDist.rangeByFuel.totalAvailableRange.value,
                                    ack: true,
                                });
                            }

                            const batteryStatus = evStatus.batteryStatus;
                            const batteryRangeConfig = Number(this.config?.batteryRange) || 0;
                            if (drvDist.rangeByFuel.evModeRange?.value !== undefined) {
                                let evRange = drvDist.rangeByFuel.evModeRange.value;
                                if (evRange < 1 && batteryRangeConfig > 0 && typeof batteryStatus === 'number') {
                                    evRange = Math.round(((batteryStatus / 100) * batteryRangeConfig) * 100) / 100;
                                }
                                this.setState(`${vin}.vehicleStatus.evModeRange`, {
                                    val: evRange,
                                    ack: true,
                                });
                            }

                            if (drvDist.rangeByFuel.gasModeRange?.value !== undefined) {
                                //Only for PHEV
                                this.setState(`${vin}.vehicleStatus.gasModeRange`, {
                                    val: drvDist.rangeByFuel.gasModeRange.value,
                                    ack: true,
                                });
                            }
                        }
                    }

                    this.setState(`${vin}.vehicleStatus.battery.soc`, {
                        val: newStatus.vehicleStatus.evStatus.batteryStatus,
                        ack: true
                    });
                    this.setState(`${vin}.vehicleStatus.battery.charge`, {
                        val: newStatus.vehicleStatus.evStatus.batteryCharge,
                        ack: true
                    });


                    this.setState(`${vin}.vehicleStatus.battery.plugin`, {
                        val: newStatus.vehicleStatus.evStatus.batteryPlugin,
                        ack: true
                    });

                    //Ladezeit anzeigen
                    if (newStatus.vehicleStatus.evStatus.remainTime2 && newStatus.vehicleStatus.evStatus.remainTime2.atc) {
                        this.setState(`${vin}.vehicleStatus.battery.minutes_to_charged`, {
                            val: newStatus.vehicleStatus.evStatus.remainTime2.atc.value,
                            ack: true,
                        });
                        this.log.debug('Folgende Ladezeitenmöglichkeiten wurden gefunden:');
                        this.log.debug(JSON.stringify(newStatus.vehicleStatus.evStatus.remainTime2));
                    }
                }
            }


            if (newStatus.hasOwnProperty('ccs2Status')) {
                this.log.debug(`ccs2Status: ${JSON.stringify(newStatus.ccs2Status)}`);


                // Battery
                this.setState(`${vin}.vehicleStatus.battery.soc-12V`, {
                    val: newStatus.ccs2Status.state.Vehicle.Electronics.Battery.Level,
                    ack: true
                });

                if (newStatus.ccs2Status.state.Vehicle.Green.hasOwnProperty('BatteryManagement')) {
                    if (newStatus.ccs2Status.state.Vehicle.Green.BatteryManagement.hasOwnProperty('BatteryRemain')) {
                        this.setState(`${vin}.vehicleStatus.battery.soc`, {
                            val: newStatus.ccs2Status.state.Vehicle.Green.BatteryManagement.BatteryRemain.Ratio,
                            ack: true
                        });
                    }
                }

                if (newStatus.ccs2Status.state.Vehicle.Green?.ChargingInformation?.hasOwnProperty('ConnectorFastening')) {
                    this.setState(`${vin}.vehicleStatus.battery.charge`, {
                        val: newStatus.ccs2Status.state.Vehicle.Green.ChargingInformation.ConnectorFastening.State == 1 ? true : false,
                        ack: true
                    });
                }

                if (newStatus.ccs2Status.state.Vehicle.Green.ChargingInformation.hasOwnProperty('Charging')) {
                    this.setState(`${vin}.vehicleStatus.battery.minutes_to_charged`, {
                        val: newStatus.ccs2Status.state.Vehicle.Green.ChargingInformation.Charging.RemainTime,
                        ack: true,
                    });
                }

                if (newStatus.ccs2Status.state.Vehicle.Green.hasOwnProperty('BatteryManagement')) {
                    if (newStatus.ccs2Status.state.Vehicle.Green.BatteryManagement.hasOwnProperty('SoH')) {
                        this.setState(`${vin}.vehicleStatus.battery.soh`, {
                            val: newStatus.ccs2Status.state.Vehicle.Green.BatteryManagement.SoH.Ratio,
                            ack: true,
                        });
                    }
                }


                //fast  = 0  -> Index 0 ist fast
                if (newStatus.ccs2Status.state.Vehicle.Green.ChargingInformation.hasOwnProperty('TargetSoC')) {
                    this.slow_charging = newStatus.ccs2Status.state.Vehicle.Green.ChargingInformation.TargetSoC.Standard;
                    this.setState(`${vin}.control.charge_limit_slow`, {
                        val: this.slow_charging,
                        ack: true,
                    });

                    this.fast_charging = newStatus.ccs2Status.state.Vehicle.Green.ChargingInformation.TargetSoC.Quick;
                    this.setState(`${vin}.control.charge_limit_fast`, {
                        val: this.fast_charging,
                        ack: true,
                    });
                }
            } else {
                if (newStatus.vehicleStatus.hasOwnProperty('battery')) {
                    this.setState(`${vin}.vehicleStatus.battery.soc-12V`, {
                        val: newStatus.vehicleStatus.battery.batSoc,
                        ack: true
                    });
                    this.setState(`${vin}.vehicleStatus.battery.state-12V`, {
                        val: newStatus.vehicleStatus.battery.batState,
                        ack: true
                    });
                }
            }

            //door
            this.setState(`${vin}.vehicleStatus.doorLock`, {
                val: newStatus.vehicleStatus.doorLock,
                ack: true
            });
            this.setState(`${vin}.vehicleStatus.trunkOpen`, {
                val: newStatus.vehicleStatus.trunkOpen,
                ack: true
            });
            this.setState(`${vin}.vehicleStatus.hoodOpen`, {
                val: newStatus.vehicleStatus.hoodOpen,
                ack: true
            });

            await this.checkDoor(vin, newStatus.vehicleStatus.doorOpen);

            //status parameter - airCtrlOn bereits am Anfang der Methode gesetzt
            this.setState(`${vin}.vehicleStatus.smartKeyBatteryWarning`, {
                val: newStatus.vehicleStatus.smartKeyBatteryWarning,
                ack: true
            });
            this.setState(`${vin}.vehicleStatus.washerFluidStatus`, {
                val: newStatus.vehicleStatus.washerFluidStatus,
                ack: true
            });
            this.setState(`${vin}.vehicleStatus.breakOilStatus`, {
                val: newStatus.vehicleStatus.breakOilStatus,
                ack: true
            });

            let steerWheelHeat = newStatus.vehicleStatus.steerWheelHeat;

            if (typeof steerWheelHeat == 'number') {
                steerWheelHeat = steerWheelHeat == 0 ? false : true;
            }

            this.setState(`${vin}.vehicleStatus.steerWheelHeat`, {val: steerWheelHeat, ack: true});
            this.setState(`${vin}.vehicleStatus.sideBackWindowHeat`, {
                val: newStatus.vehicleStatus.sideBackWindowHeat,
                ack: true
            });

            // hier 12V merken (nur wenn nicht ccs2Status bereits gesetzt hat)
            if (!newStatus.hasOwnProperty('ccs2Status') && newStatus.vehicleStatus.hasOwnProperty('battery')) {
                this.log.debug(`Set ${newStatus.vehicleStatus.battery.batSoc} battery state for ${vin}`);
                this.batteryState12V[vin] = newStatus.vehicleStatus.battery.batSoc;
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log.error(msg);
            if (err instanceof Error && err.stack) {
                this.log.error(err.stack);
            }
        }
    }

    async checkDoor(vin, doors) {
        if (doors != undefined) {
            let frontLeft = doors.frontLeft;
            let frontRight = doors.frontRight;
            let backLeft = doors.backLeft;
            let backRight = doors.backRight;

            // HEV hyundai send 0 but we need boolean
            if (typeof frontLeft == 'number') {
                frontLeft = frontLeft == 0 ? false : true;
            }

            if (typeof frontRight == 'number') {
                frontRight = frontRight == 0 ? false : true;
            }

            if (typeof backLeft == 'number') {
                backLeft = backLeft == 0 ? false : true;
            }

            if (typeof backRight == 'number') {
                backRight = backRight == 0 ? false : true;
            }

            this.setState(`${vin}.vehicleStatus.doorOpen.frontLeft`, {val: frontLeft, ack: true});
            this.setState(`${vin}.vehicleStatus.doorOpen.frontRight`, {val: frontRight, ack: true});
            this.setState(`${vin}.vehicleStatus.doorOpen.backLeft`, {val: backLeft, ack: true});
            this.setState(`${vin}.vehicleStatus.doorOpen.backRight`, {val: backRight, ack: true});
        }
    }


    getCircularReplacer() {
        const seen = new WeakSet();
        return (key, value) => {
            if (typeof value === 'object' && value !== null) {
                if (seen.has(value)) {
                    return;
                }
                seen.add(value);
            }
            return value;
        };
    }

    getCelsiusFromTempcode(tempCode) {
        const tempRange = [];
        //Range for EU
        for (let i = 14; i <= 30; i += 0.5) {
            tempRange.push(i);
        }
        const tempIndex = parseInt(tempCode, 16);
        if (isNaN(tempIndex) || tempIndex < 0 || tempIndex >= tempRange.length) {
            this.log.warn(`getCelsiusFromTempcode: ungültiger tempCode "${tempCode}" (Index ${tempIndex})`);
            return null;
        }
        return tempRange[tempIndex];
    }

    /**
     * Converts a Celsius temperature (14..30 in 0.5 steps) to the EU legacy hex tempCode (e.g. 18 -> "08H").
     *
     * @param {number} celsius Target temperature in Celsius
     * @returns {string} Hex tempCode for legacy /control/temperature endpoint
     */
    getTempcodeFromCelsius(celsius) {
        const clamped = Math.min(30, Math.max(14, Math.round(Number(celsius) * 2) / 2));
        const index = Math.round((clamped - 14) / 0.5);
        return `${index.toString(16).toUpperCase().padStart(2, '0')}H`;
    }

    /**
     * Starts remote climate control using either the CCS2 endpoint (/ccs2/control/temperature)
     * or the legacy endpoint (/control/temperature), supporting seat, steering wheel, mirror/rear
     * window heating, front defrost, and duration.
     *
     * @param {object} vehicle bluelinky EuropeanVehicle instance
     * @param {string} vin Vehicle identification number
     * @returns {Promise<string>} API response body
     */
    async startClimate(vehicle, vin) {
        const [
            airTempC,
            defrost,
            heating,
            sideRearMirrorState,
            steeringWheelState,
            driverSeatState,
            passengerSeatState,
            rearLeftSeatState,
            rearRightSeatState,
            durationState,
        ] = await Promise.all([
            this.getStateAsync(`${vin}.control.clima.set.airTemp`),
            this.getStateAsync(`${vin}.control.clima.set.defrost`),
            this.getStateAsync(`${vin}.control.clima.set.heating`),
            this.getStateAsync(`${vin}.control.clima.set.sideRearMirrorHeating`),
            this.getStateAsync(`${vin}.control.clima.set.steeringWheelHeating`),
            this.getStateAsync(`${vin}.control.clima.set.driverSeatClimate`),
            this.getStateAsync(`${vin}.control.clima.set.passengerSeatClimate`),
            this.getStateAsync(`${vin}.control.clima.set.rearLeftSeatClimate`),
            this.getStateAsync(`${vin}.control.clima.set.rearRightSeatClimate`),
            this.getStateAsync(`${vin}.control.clima.set.duration`),
        ]);

        if (!airTempC || !defrost || !heating) {
            throw new Error('Required climate states (airTemp, defrost, heating) not found');
        }

        const temperature = Math.min(30, Math.max(14, Math.round((Number(airTempC.val) || 18) * 2) / 2));
        const duration = Math.min(30, Math.max(1, Number(durationState && durationState.val) || 10));
        const defrostVal = Boolean(defrost.val);
        const heatingVal = Number(heating.val) || 0;
        const sideRearMirror = Boolean(sideRearMirrorState && sideRearMirrorState.val) || [1, 2, 4].includes(heatingVal);
        const rawSteering = Number(steeringWheelState && steeringWheelState.val) || 0;
        const steeringWheel = Math.min(2, Math.max(0, rawSteering > 0 ? rawSteering : ([1, 3, 4].includes(heatingVal) ? 1 : 0)));
        const parseSeat = st => {
            const v = Number(st && st.val) || 0;
            return v >= 0 && v <= 8 ? v : 0;
        };
        const driverSeat = parseSeat(driverSeatState);
        const passengerSeat = parseSeat(passengerSeatState);
        const rearLeftSeat = parseSeat(rearLeftSeatState);
        const rearRightSeat = parseSeat(rearRightSeatState);

        const httpService = await vehicle.controller.getVehicleHttpService();
        const vehicleId = vehicle.vehicleConfig.id;

        if (vehicle.vehicleConfig.ccuCCS2ProtocolSupport) {
            const payload = {
                command: 'start',
                ignitionDuration: duration,
                strgWhlHeating: steeringWheel,
                hvacTempType: 1,
                hvacTemp: temperature,
                sideRearMirrorHeating: sideRearMirror ? 1 : 0,
                drvSeatLoc: 'L',
                seatClimateInfo: {
                    drvSeatClimateState: driverSeat,
                    psgSeatClimateState: passengerSeat,
                    rrSeatClimateState: rearRightSeat,
                    rlSeatClimateState: rearLeftSeat,
                },
                tempUnit: 'C',
                windshieldFrontDefogState: defrostVal,
            };
            this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/ccs2/control/temperature: ${JSON.stringify(payload)}`);
            const resp = await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/ccs2/control/temperature`, { body: payload });
            return resp.body;
        }

        const options = {
            defrost: defrostVal,
            heating1: heatingVal || (sideRearMirror || steeringWheel > 0 ? 1 : 0),
            igniOnDuration: duration,
        };
        if (steeringWheel > 0) {
            options.wheelHeating = steeringWheel;
        }
        if (sideRearMirror) {
            options.sideRearMirrorHeating = 1;
        }
        if (driverSeat > 0 || passengerSeat > 0 || rearLeftSeat > 0 || rearRightSeat > 0) {
            options.seatHeaterVentCMD = {
                drvSeatOptCmd: driverSeat,
                astSeatOptCmd: passengerSeat,
                rlSeatOptCmd: rearLeftSeat,
                rrSeatOptCmd: rearRightSeat,
            };
        }

        const legacyPayload = {
            action: 'start',
            hvacType: 0,
            options,
            tempCode: this.getTempcodeFromCelsius(temperature),
            unit: 'C',
        };
        this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/control/temperature: ${JSON.stringify(legacyPayload)}`);
        const resp = await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/control/temperature`, { body: legacyPayload });
        return resp.body;
    }

    /**
     * Stops remote climate control using either the CCS2 endpoint or legacy bluelinky stop().
     *
     * @param {object} vehicle bluelinky EuropeanVehicle instance
     * @returns {Promise<string>} API response body
     */
    async stopClimate(vehicle) {
        if (vehicle.vehicleConfig && vehicle.vehicleConfig.ccuCCS2ProtocolSupport) {
            const httpService = await vehicle.controller.getVehicleHttpService();
            const vehicleId = vehicle.vehicleConfig.id;
            const payload = { command: 'stop' };
            this.log.debug(`Sending POST /api/v2/spa/vehicles/${vehicleId}/ccs2/control/temperature: ${JSON.stringify(payload)}`);
            const resp = await httpService.post(`/api/v2/spa/vehicles/${vehicleId}/ccs2/control/temperature`, { body: payload });
            return resp.body;
        }
        return await vehicle.stop();
    }
}

if (require.main !== module) {
    module.exports = (options) => new Bluelink(options);
} else {
    new Bluelink();
}

