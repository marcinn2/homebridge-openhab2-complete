'use strict';

const {URL} = require('url');
const {EventSource} = require('eventsource');
const {Cache} = require('./Cache');
var needle = require('needle');

// 30 mins ttl for cached item states
const valueCacheTTL = 30 * 60 * 1000;
// Checking every minute, if item states from the cache need to be cleared
const monitorInterval = 5 * 60 * 1000;
// Timeouts for all requests towards openHAB, an unresponsive openHAB must not
// leave HomeKit requests or the startup sequence hanging indefinitely
const needleTimeouts = {
    open_timeout: 10 * 1000,
    response_timeout: 10 * 1000,
    read_timeout: 10 * 1000
};

// needle parses JSON bodies automatically, but only if the content type is right,
// so this normalizes whatever arrived into a parsed JSON structure
function parseJSONBody(body) {
    if (Buffer.isBuffer(body)) {
        return JSON.parse(body.toString('utf8'));
    }
    if (typeof body === 'string') {
        return JSON.parse(body);
    }
    return body;
}

class OpenHAB {

    constructor(config, log) {
        this._log = log;

        if(config.host.startsWith("http://") || config.host.startsWith("https://")) {
            this._hostname = config.host;
        } else {
            this._hostname = `http://${config.host}`;
        }
        this._port = config.port;
        this._username = config.username;
        this._password = config.password;

        this._valueCache = new Cache(log, valueCacheTTL, monitorInterval);

        this._valueCache.on('expired', function (habItem) {
            this._log.debug(`Item ${habItem}'s state was cleared from the cache, getting the current value`);
            this._getStateWithoutCache(habItem, function(error, value) {
                if(error) {
                   this._log.error(`Unable to set new value for ${habItem}: ${error.message}`);
                } else {
                    if(this._subscriptions[habItem] !== undefined) {
                        this._log.debug(`Received new state for item ${habItem}: ${value}`);
                        this._subscriptions[habItem].forEach(function (callback) {
                            callback(value, habItem);
                        });
                    } else {
                        this._log.debug(`Not pushing new value for ${habItem}, because it is not registered with homebridge`);
                    }
                }
            }.bind(this));
        }.bind(this));

        this._typeCache = new Cache(log);

        this._subscriptions = {};
    }

    _getURL(pathname, search) {
        let newURL = new URL(this._hostname);
        if(this._port !== undefined) {
            newURL.port = this._port;
        }
        if(pathname) {
            newURL.pathname = pathname;
        }
        if(search) {
            newURL.search = search;
        }
        let url = {};
        url.public = newURL.href;
        if (this._username && this._password) {
            newURL.username = this._username;
            newURL.password = this._password;
        }
        url.href = newURL.href;
        return url;
    }

    async isOnline() {
        let myURL = this._getURL(`/rest/items`);
        try {
          const response = await needle('get', myURL.href, null, needleTimeouts);
          this._log.debug(`Online request for openHAB (${myURL.public}) resulted in status code ${response.statusCode}`);
          return response.statusCode === 200;
        } catch (e) {
          this._log.debug(`Unable to retrieve openHAB URL ${myURL.public}: ${e}`);
          return false;
        }
    }

    getState(habItem, callback) {
        let cachedValue = this._valueCache.get(habItem);
        if(cachedValue) {
            this._log.debug(`Getting value for ${habItem} from the cache`);
            callback(null, cachedValue);
        } else {
            this._log.debug(`Getting value for ${habItem} from openHAB, because no cached state exists`);
            this._getStateWithoutCache(habItem, callback);
        }
    }

    _getStateWithoutCache(habItem, callback) {
        let myURL = this._getURL(`/rest/items/${habItem}/state`).href;
        this._log.debug(`Getting value for ${habItem} from openHAB`);
        needle.get(
            myURL,
            needleTimeouts,
            function (error, response, body) {
                let returnedError = null;
                let returnedValue = null;
                if(error) {
                    returnedError = error;
                } else if (response.statusCode === 404) {
                    returnedError = new Error(`Item does not exist!`);
                } else if (!(body)) {
                    returnedError = new Error(`Unable to retrieve state`);
                } else {
                    returnedValue = this._cleanOpenHABState(body);
                    this._log.debug(`Caching value ${returnedValue} for ${habItem}`);
                    this._valueCache.set(habItem, returnedValue);
                }

                if(callback !== null && callback !== undefined && typeof (callback) === "function") {
                    callback(returnedError, returnedValue);
                }
            }.bind(this)
        )
    }

    sendCommand(habItem, command, callback) {
        if(this._valueCache.exists(habItem)) {
            this._log.debug(`Invalidating cache for ${habItem}`);
            this._valueCache.del(habItem);
        }
        let myURL = this._getURL(`/rest/items/${habItem}`).href;
        var plainTextHeader = {
            headers: {
                'Content-Type': 'text/plain'
            }
        }
        needle.post(
            myURL,
            command,
            Object.assign({}, needleTimeouts, plainTextHeader),
            function(error, response) {
                if(error) {
                    callback(error);
                } else if (response.statusCode === 404) {
                    callback(new Error(`Item does not exist!`));
                } else if (response.statusCode === 400) {
                    callback(new Error(`Item command null`));
                } else {
                    callback(null);
                }
            }
        )
    }

    updateState(habItem, state, callback) {
        if(this._valueCache.exists(habItem)) {
            this._log.debug(`Invalidating cache for ${habItem}`);
            this._valueCache.del(habItem);
        }
        let myURL = this._getURL(`/rest/items/${habItem}/state`).href;
        needle.put(myURL, state, needleTimeouts, function(error, response) {
            if(error) {
                callback(error);
            } else if (response.statusCode === 404) {
                callback(new Error(`Item does not exist!`));
            } else if (response.statusCode === 400) {
                callback(new Error(`Item state null`));
            } else {
                callback(null);
            }
        })
    }

    // Will call callback with callback(error, type)
    getItemType(habItem) {
        return this._typeCache.get(habItem);
    }

    async syncItemTypes() {
        this._log.info(`Syncing all items & types from openHAB`);
        let myURL = this._getURL(`/rest/items`, `recursive=false&fields=name%2Ctype%2Ceditable`).href;
        const response = await needle('get', myURL, null, needleTimeouts);
        if (response.statusCode !== 200) {
            throw new Error(`Unable to get items: HTTP code ${response.statusCode}!`);
        }
        const items = parseJSONBody(response.body);
        if(items.length > 0) {
            this._log.debug(`Got array with ${items.length} item/s`);
            items.forEach(function(item) {
                let type = this._cleanOpenHABType(item.type);
                this._log.debug(`Got item ${item.name} of type ${type}, adding to type cache`);
                this._typeCache.set(item.name, type);
            }.bind(this));
        } else {
            this._log.error(`Received no items from openHAB, unable to sync states!`);
        }
        this._log.debug(`Done syncing all items & types!`);
    }

    async syncItemValues() {
        this._log.info(`Syncing all item values from openHAB`);
        let myURL = this._getURL(`/rest/items`, `recursive=false&fields=name%2Cstate%2Ceditable`).href;
        const response = await needle('get', myURL, null, needleTimeouts);
        if (response.statusCode !== 200) {
            throw new Error(`Unable to get item values: HTTP code ${response.statusCode}!`);
        }
        const items = parseJSONBody(response.body);
        if(items.length > 0) {
            this._log.debug(`Got array with ${items.length} item/s`);
            items.forEach(function(item) {
                if(this._subscriptions[item.name] !== undefined) {
                    let state = this._cleanOpenHABState(item.state);
                    this._log.debug(`Got item ${item.name} with value ${state}, adding to value cache`);
                    this._valueCache.set(item.name, state);
                } else {
                    this._log.debug(`Got item ${item.name} with value ${item.state}, not adding to value cache, since it is not linked to homebridge!`);
                }
            }.bind(this));
        } else {
            this._log.error(`Received no items from openHAB, unable to sync states!`);
        }
        this._log.debug(`Done syncing all items values!`)
    }

    async getOpenHABAPIVersion() {
        this._log.debug(`Trying to identify openHAB API Version for host (${this._hostname})...`);
        let myURL = this._getURL(`/rest/`);
        const response = await needle('get', myURL.href, null, needleTimeouts);
        if (response.statusCode !== 200) {
            throw new Error(`Unable to get openHAB API Version: HTTP code ${response.statusCode}!`);
        }
        const parsedBody = parseJSONBody(response.body);
        let version = parseInt(parsedBody.version);
        if (isNaN(version)) {
            throw new Error(`Unable to parse openHAB API Version from '${parsedBody.version}'!`);
        }
        this._log.debug(`openHAB API Version for host (${this._hostname}) is (${version}).`);
        return version;
    }

    async getItemsTopic() {
        if (typeof this._apiVersion === 'undefined') {
            try {
                this._apiVersion = await this.getOpenHABAPIVersion();
            } catch (e) {
                // Not memoizing the failure, so the next call determines the version again
                this._log.warn(`Unable to identify openHAB API version (${e.message}), assuming a current version for now`);
                return 'openhab/items/*';
            }
        }
        if(this._apiVersion >= 4) {
            return 'openhab/items/*';
        }
        else {
            return 'smarthome/items/';
        }
    }

    subscribe(habItem, callback) {
        if(!this._subscriptions[habItem]) {
            this._subscriptions[habItem] = [];
        }
        this._log.debug(`Queueing subscription for ${habItem}`);
        this._subscriptions[habItem].push(callback);
    }

    async startSubscription() {
        const itemsTopic = await this.getItemsTopic();
        // eventsource is fetch based and refuses URLs carrying credentials, so basic
        // auth has to be injected as a header on the underlying fetch instead
        let myURL = this._getURL('/rest/events',`topics=${itemsTopic}`).public;
        let eventSourceInit = {};
        if (this._username && this._password) {
            let authorization = `Basic ${Buffer.from(`${this._username}:${this._password}`).toString('base64')}`;
            eventSourceInit.fetch = function (input, init) {
                let headers = new Headers(init.headers);
                headers.set('Authorization', authorization);
                return fetch(input, {...init, headers: headers});
            };
        }

        if(this._eventSource) {
            this._log.debug(`Closing previous subscription service before reconnecting`);
            this._eventSource.close();
        }

        let source = new EventSource(myURL, eventSourceInit);
        this._eventSource = source;
        source.onmessage = function (eventPayload) {
            let eventData = JSON.parse(eventPayload.data);
            if (eventData.type === "ItemStateChangedEvent") {
                let item = eventData.topic.replace(itemsTopic.replace("*", ""), "").replace("/statechanged", "");
                let value = this._cleanOpenHABState(JSON.parse(eventData.payload).value);

                if(this._subscriptions[item] !== undefined) {
                    this._log.debug(`Received new state for item ${item}: ${value}`);
                    this._valueCache.set(item, value);
                    this._subscriptions[item].forEach(function(callback){
                        callback(value, item);
                    });
                } else {
                    this._log.debug(`Ignoring new state for item ${item} (${value}), because it is not registered with homebridge`);
                }
            }
        }.bind(this);
        source.onerror = function (err) {
            let msg = err.code ? `${err.code}: ${err.message}` : err.message;
            // eventsource retries transient failures on its own, only a stream it gave
            // up on (readyState CLOSED) has to be restarted from here
            if (source.readyState === EventSource.CLOSED) {
                this._log.error(`Subscription service closed (${msg}), trying to reconnect in 1sec...`);
                setTimeout(function () {
                    if(this._eventSource !== source) {
                        this._log.debug(`Subscription service was already restarted, skipping reconnect`);
                        return;
                    }
                    this._log.warn(`Trying to reconnect subscription service...`);
                    this.startSubscription().catch(function (e) {
                        this._log.error(`Unable to restart subscription service: ${e.message}`);
                    }.bind(this));
                }.bind(this), 1000);
            } else {
                this._log.error(`Subscription service error, reconnecting automatically: ${msg}`);
            }
        }.bind(this);
    }

    // This function is called before a value received from openHAB was passed to the cache or homebridge application
    _cleanOpenHABState(value) {
        // This checks if the value is a number (eventually followed by a unit) and extracts only the number
        let matchedValue =  value.match(/^-?\d+((\.|,)\d*)*/i);
        if (matchedValue) {
            // This checks if the value is a number followed by a scientific exponent (e.g. `7E+1`), normalizing notation
            let exponentMatch = value.match(/E\+\d*/i);
            if(exponentMatch) {
                let tempValue = matchedValue[0] * Math.pow(10, parseInt(exponentMatch[0].substring(2)));
                this._log.debug(`Recognized number with potential unit and scientific exponent (${value}), normalizing to ${tempValue}`);
                return `${tempValue}`;
            } else {
                this._log.debug(`Recognized number with potential unit (${value}), extracting only the number: ${matchedValue[0]}`);
                return matchedValue[0];
            }
        } else {
            return value;
        }
    }

    // This function is called before a type received from openHAB was passed to the cache or homebridge application
    _cleanOpenHABType(type) {
        if(type.startsWith("Number")) {
            this._log.debug(`Received item type ${type}, transforming to 'Number'`);
            return "Number";
        } else {
            return type;
        }
    }
}

module.exports = {OpenHAB};
