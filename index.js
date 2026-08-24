const fs = require('fs');
const {delay} = require('./util/Util');

const version = require('./package').version;
const pluginName = require('./package').name;
const platformName = 'openHAB2-Complete';

const {OpenHAB} = require('./util/OpenHAB');

const {Accessory} = require('./util/Accessory');

const UUID = {
    AccessoryInformationService: "0000003E-0000-1000-8000-0026BB765291",
    BatteryService: "00000096-0000-1000-8000-0026BB765291"
};

const {BATTERY_CONFIG} = require('./accessory/characteristic/Battery');

module.exports = (api) => {
    api.registerPlatform(platformName, OpenHABComplete);
};

const OpenHABComplete = class {
    constructor(log, config, api) {

        this._log = log;
        this._config = config;
        this.accessories = [];

        if(!(this._config.host)) {
            const msg = `OpenHAB host not configured!`;
            this._log.error(msg);
            throw new Error(msg);
        } else if(!(api)) {
           const msg = `API element not set, please update your homebridge installation`;
           this._log.error(msg);
           throw new Error(msg);
       } else {
            this._platform = {
                openHAB: new OpenHAB(config, log),
                api:  api,
                log: log
            };
        }

        this._factories = {};

        // Loading accessories from file system
        this._log(`Loading accessory types...`);
        let accessoryDirectory = `${__dirname}/accessory`;
        let accessoryFiles = fs.readdirSync(accessoryDirectory, {"withFileTypes": true});
        accessoryFiles.forEach(function (accessoryFile) {
            if(accessoryFile.isFile()) {
                let accessoryFilePath = `${accessoryDirectory}/${accessoryFile.name}`;
                let accessoryFileName = accessoryFilePath.split(/[\\/]/).pop();

                let accessoryType = require(accessoryFilePath).type;
                if(accessoryType === undefined || !(typeof accessoryType === "string")) {
                    this._log.warn(`Ignoring ${accessoryFileName} due to missing 'type' definition`);
                } else {
                    this._log.debug(`Found accessory of type ${accessoryType}`);
                    let accessoryFactory = require(accessoryFilePath).createAccessory;
                    if(accessoryFactory === undefined || !(typeof accessoryFactory === "function")) {
                        this._log.warn(`Ignoring ${accessoryFileName}, due to missing 'createAccessory' definition`);
                    } else if (this._factories[accessoryType]) {
                        this._log.warn(`There is already an accessory of type ${accessoryType} loaded, skipping this`);
                    } else {
                        this._log(`Loading and activating accessory type ${accessoryType}`);
                        this._factories[accessoryType] = require(accessoryFilePath).createAccessory;
                    }
                }
            }
        }.bind(this));

        // Number of times the plugin checks if openHAB is online during startup (one check
        // every 2 seconds), before giving up and disabling itself for this Homebridge run
        this._maxStartupRetries = OpenHABComplete._parsePositiveInt(config.startupConnectRetries, 150, this._log, 'startupConnectRetries');
        // Grace period (in seconds) after openHAB's REST API came up, giving it time to
        // finish loading all items before they are synced
        this._startupDelay = OpenHABComplete._parsePositiveInt(config.startupDelay, 10, this._log, 'startupDelay');

        this._log.info(`'OpenHAB2 - Complete Edition' plugin loaded - Version ${version}`);
        this._log.info(`---`);
        api.on('didFinishLaunching', function() {
            this._start().catch(function(e) {
                this._log.error(`Unable to start the openHAB2-Complete platform: ${e.message}`);
            }.bind(this));
        }.bind(this))
    }

    static _parsePositiveInt(value, defaultValue, log, name) {
        if (value === undefined) {
            return defaultValue;
        }
        const parsed = parseInt(value);
        if (!isNaN(parsed) && parsed >= 0) {
            return parsed;
        }
        log.warn(`Ignoring invalid ${name} value (${value}), using default of ${defaultValue}`);
        return defaultValue;
    }

    async _start() {
        const openHAB = this._platform.openHAB;
        this._log.info(`Waiting for openHAB host (${this._config.host}) to come online...`);
        let attempt = 0;
        while(!(await openHAB.isOnline())) {
            if(++attempt > this._maxStartupRetries) {
                this._log.error(`openHAB host (${this._config.host}) not reachable after ${attempt} attempts, giving up! Restart homebridge or fix the connection to recover.`);
                return;
            }
            this._log.debug(`openHAB host (${this._config.host}) not online yet, retrying in 2sec (attempt ${attempt}/${this._maxStartupRetries})...`);
            await delay(2000);
        }
        this._log.info(`openHAB host (${this._config.host}) is online, now syncing...`);
        await delay(this._startupDelay * 1000);
        await openHAB.syncItemTypes();

        let _accessories = [];
        const configuration = this._config.accessories;
        this._log.info(`Loading accessories from configuration, this might take a while...`);
        configuration.forEach(function(acc) {
            let accessory = this.parseAccessoryConfiguration(acc);
            if(accessory !== undefined) {
                if(accessory instanceof Array) {
                    _accessories = _accessories.concat(accessory);
                } else {
                    _accessories.push(accessory);
                }
            }
        }.bind(this));
        await openHAB.startSubscription();
        await openHAB.syncItemValues();
        for(let val of _accessories) {
                this._platform.api.registerPlatformAccessories(pluginName, platformName, [val.getAccessory()]);
        }
        this._log.info(`Finished loading ${_accessories.length} accessories from configuration`);
        this._log.info(`---`);
    }

    /**
     * Homebridge will call the "configureAccessory" method once for every cached
     * accessory restored
     */
    configureAccessory(accessory) {
        this._log.debug(`Restored ${accessory.UUID}, adding to list, in order to remove later!`)
        this.accessories.push(accessory);
    }

    parseAccessoryConfiguration(configuration) {
        try {
            if (!(configuration.type)) {
                throw new Error(`Invalid configuration: Accessory type is undefined: ${JSON.stringify(configuration)}`);
            }

            if(configuration.type === "group") {
                if(configuration.items && configuration.items instanceof Array) {
                    let groupAccessoryConfig = {};

                    if (configuration.name) {
                        groupAccessoryConfig.serialNumber = this._platform.api.hap.uuid.generate(configuration.name + "-" + configuration.type)
                        groupAccessoryConfig.name = configuration.name;
                        groupAccessoryConfig.version = version;
                        if (configuration.model) {
                            groupAccessoryConfig.model = configuration.model;
                        } else {
                            groupAccessoryConfig.model = "Generic Accessory Group"
                        }
                        // Merging battery items
                        groupAccessoryConfig[BATTERY_CONFIG.batteryItem] = configuration[BATTERY_CONFIG.batteryItem];
                        groupAccessoryConfig[BATTERY_CONFIG.batteryItemInverted] = configuration[BATTERY_CONFIG.batteryItemInverted];
                        groupAccessoryConfig[BATTERY_CONFIG.batteryItemThreshold] = configuration[BATTERY_CONFIG.batteryItemThreshold];
                        groupAccessoryConfig[BATTERY_CONFIG.batteryItemChargingState] = configuration[BATTERY_CONFIG.batteryItemChargingState];
                        groupAccessoryConfig[BATTERY_CONFIG.batteryItemChargingStateInverted] = configuration[BATTERY_CONFIG.batteryItemChargingStateInverted];
                    } else {
                        throw new Error(`Invalid configuration: Accessory name is undefined: ${JSON.stringify(configuration)}`);
                    }

                    const cachedAccessory = this.accessories.find(cachedAccessory => cachedAccessory.UUID === groupAccessoryConfig.serialNumber)
                    if (cachedAccessory != undefined) {
                        this._log.debug(`Accessory group '${groupAccessoryConfig.name}' (${configuration.model}) already loaded from cache, removing!`);
                        this._platform.api.unregisterPlatformAccessories(pluginName, platformName, [cachedAccessory]);
                    }

                    this._log.debug(`Found accessory group in config: '${groupAccessoryConfig.name}' (${configuration.model})`);
                    let accessoryGroup = [];

                    // Get all accessory from the group
                    for (let i = 0; i < configuration.items.length; i++) {
                        let accessory = this.parseAccessoryConfiguration(configuration.items[i]);
                        if (accessory !== undefined) {
                            if (accessory instanceof Array) {
                                accessoryGroup = accessoryGroup.concat(accessory);
                            } else {
                                accessoryGroup.push(accessory);
                            }
                        }
                    }

                    // Merge all provided services, except battery and accessory information services
                    let groupAccessoryServices = [];
                    for (let i = 0; i < accessoryGroup.length; i++) {
                        let groupedAccessory = accessoryGroup[i];
                        for (let n = 0; n < groupedAccessory._services.length; n++) {
                            let groupedService = groupedAccessory._services[n];
                            if (groupedService.UUID === UUID.AccessoryInformationService) {
                                this._log.debug(`Ignoring Accessory Information Service for grouped accessory ${groupAccessoryConfig.name}`)
                            } else if (groupedService.UUID === UUID.BatteryService) {
                                this._log.debug(`Ignoring Battery Service for grouped accessory ${groupAccessoryConfig.name}`)
                            } else {
                                groupedService.subtype = `${groupedAccessory.uuid_base}`;
                                groupAccessoryServices.push(groupedService);
                            }
                        }
                    }
                    this._log.debug(`Creating grouped accessory ${groupAccessoryConfig.name} (${configuration.model}) with ${accessoryGroup.length} accessories and ${groupAccessoryServices.length} services`);
                    let groupAccessory = new Accessory(this._platform, groupAccessoryConfig);
                    groupAccessory._services = groupAccessory._services.concat(groupAccessoryServices);
                    groupAccessory._services.unshift(groupAccessory._getAccessoryInformationService(groupAccessoryConfig.model));
                    this._log.info(`Created grouped accessory ${groupAccessoryConfig.name} (${configuration.model}) with ${accessoryGroup.length} accessories and ${groupAccessoryServices.length} services`);
                    return groupAccessory;
                } else {
                   throw new Error(`Invalid configuration: Accessory group does not define items: ${JSON.stringify(configuration)}`);
                }
            } else {
                // Not an accessory group
                const factory = this._factories[configuration.type];
                if (factory === undefined) {
                    throw new Error(`Invalid configuration: Accessory type is unknown: ${configuration.type}`);
                }

                //
                // Multiple items of the same type grouped in a configuration array
                //
                if(configuration.items && configuration.items instanceof Array) {
                    let accessoryTypeGroup = [];
                    for (let i = 0; i < configuration.items.length; i++) {
                        let accessoryConfiguration = configuration.items[i];
                        accessoryConfiguration.type = configuration.type;
                        let accessory = this.parseAccessoryConfiguration(accessoryConfiguration);
                        if(accessory !== undefined) {
                            accessoryTypeGroup.push(accessory);
                        }
                    }
                    return accessoryTypeGroup;
                } else {
                    //
                    // Single item
                    //
                    if (configuration.name) {
                        configuration.serialNumber = this._platform.api.hap.uuid.generate(configuration.name + "-" + configuration.type)
                    } else {
                        throw new Error(`Invalid configuration: Accessory name is undefined: ${JSON.stringify(configuration)}`);
                    }
                    
                    const cachedAccessory = this.accessories.find(cachedAccessory => cachedAccessory.UUID === configuration.serialNumber)
                    if (cachedAccessory != undefined) {
                        this._log.debug(`Accessory '${configuration.name}' (${configuration.type}) already loaded from cache, removing!`);
                        this._platform.api.unregisterPlatformAccessories(pluginName, platformName, [cachedAccessory]);
                    }
                    
                    this._log.debug(`Found accessory in config: '${configuration.name}' (${configuration.type})`);
                    configuration.version = version;
                    // Checked that: 'serialNumber' 'version' 'name' exists and 'type' is valid
                    const accessory = factory(this._platform, configuration);
                    this._log(`Added accessory ${configuration.name} (Type: ${configuration.type})`);
                    return accessory;
                }
            }
        } catch (e) {
            this._log.warn(`Unable to add accessory ${configuration.name}: ${e}, skipping`);
            return undefined;
        }
    }
};
