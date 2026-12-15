/**
 * Utility class for creating ioBroker objects (channels and states) for a vehicle.
 */
class Create_tools {
    /**
     * Creates a new Create_tools instance.
     *
     * @param {object} adapter The ioBroker adapter instance
     */
    constructor(adapter) {
        this.adapter = adapter;
    }

    /**
     * Creates all control-related ioBroker objects for the given vehicle.
     *
     * @param {string} vin The vehicle identification number (VIN)
     * @returns {Promise<void>}
     */
    async setControlObjects(vin) {

        await this.adapter.setObjectNotExistsAsync(`${vin}.control`, {
            type: 'channel',
            common: {
                name: 'control',
                write: false,
                read: true,
            },
            native: {},
        });


        await this.adapter.setObjectNotExistsAsync(`${vin}.control.charge`, {
            type: 'state',
            common: {
                name: 'Start charging',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.charge`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.charge_stop`, {
            type: 'state',
            common: {
                name: 'Stop charging',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.charge_stop`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.lock`, {
            type: 'state',
            common: {
                name: 'Lock the vehicle',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.lock`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.unlock`, {
            type: 'state',
            common: {
                name: 'Unlock the vehicle',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.unlock`);

        if (this.adapter.config.motor == 'EV' || this.adapter.config.motor == 'HEV') {
            await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_checkDriveInfo`, {
                type: 'state',
                common: {
                    name: 'Force load Drive Infos',
                    type: 'boolean',
                    role: 'button',
                    read: true,
                    write: true,
                    def: true,
                },
                native: {},
            });

            this.adapter.subscribeStates(`${vin}.control.force_checkDriveInfo`);
        }

        if (this.adapter.config.motor == 'EV') {

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima`, {
                type: 'channel',
                common: {
                    name: 'control clima',
                    write: false,
                    read: true,
                },
                native: {},
            });

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.start`, {
                type: 'state',
                common: {
                    name: 'Start clima for the vehicle',
                    type: 'boolean',
                    role: 'button',
                    read: true,
                    write: true,
                    def: true,
                },
                native: {},
            });
            this.adapter.subscribeStates(`${vin}.control.clima.start`);

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.stop`, {
                type: 'state',
                common: {
                    name: 'Stop clima for the vehicle',
                    type: 'boolean',
                    role: 'button',
                    read: true,
                    write: true,
                    def: true,
                },
                native: {},
            });
            this.adapter.subscribeStates(`${vin}.control.clima.stop`);

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set`, {
                type: 'channel',
                common: {
                    name: 'set clima',
                    write: false,
                    read: true,
                },
                native: {},
            });

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.defrost`, {
                type: 'state',
                common: {
                    name: 'set defrost function for clima',
                    type: 'boolean',
                    role: 'state',
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.heating`, {
                type: 'state',
                common: {
                    name: 'set heating  1 or 0',
                    type: 'number',
                    role: 'state',
                    read: true,
                    write: true,
                    def: 0,
                },
                native: {},
            });

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.airTemp`, {
                type: 'state',
                common: {
                    name: 'set Vehicle air tempereature',
                    type: 'number',
                    role: 'indicator',
                    read: true,
                    write: true,
                    def: 18,
                },
                native: {},
            });

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.sideRearMirrorHeating`, {
                type: 'state',
                common: {
                    name: 'set side mirror and rear window heating',
                    type: 'boolean',
                    role: 'switch',
                    read: true,
                    write: true,
                    def: false,
                },
                native: {},
            });

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.steeringWheelHeating`, {
                type: 'state',
                common: {
                    name: 'set steering wheel heating (0=Off, 1=Low, 2=High)',
                    type: 'number',
                    role: 'level',
                    read: true,
                    write: true,
                    min: 0,
                    max: 2,
                    states: {
                        0: 'Off',
                        1: 'Low',
                        2: 'High',
                    },
                    def: 0,
                },
                native: {},
            });

            const seatClimateStates = {
                0: 'Off',
                3: 'Low Cool',
                4: 'Medium Cool',
                5: 'High Cool',
                6: 'Low Heat',
                7: 'Medium Heat',
                8: 'High Heat',
            };

            const seatClimateDefinitions = [
                ['driverSeatClimate', 'set driver seat heating/ventilation'],
                ['passengerSeatClimate', 'set passenger seat heating/ventilation'],
                ['rearLeftSeatClimate', 'set rear left seat heating/ventilation'],
                ['rearRightSeatClimate', 'set rear right seat heating/ventilation'],
            ];

            for (const [seatId, seatName] of seatClimateDefinitions) {
                await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.${seatId}`, {
                    type: 'state',
                    common: {
                        name: seatName,
                        type: 'number',
                        role: 'level',
                        read: true,
                        write: true,
                        min: 0,
                        max: 8,
                        states: seatClimateStates,
                        def: 0,
                    },
                    native: {},
                });
            }

            await this.adapter.setObjectNotExistsAsync(`${vin}.control.clima.set.duration`, {
                type: 'state',
                common: {
                    name: 'set climate control duration in minutes',
                    type: 'number',
                    role: 'level.timer',
                    unit: 'min',
                    read: true,
                    write: true,
                    min: 1,
                    max: 30,
                    def: 10,
                },
                native: {},
            });
        }
        await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_refresh_from_car`, {
            type: 'state',
            common: {
                name: 'Force refresh vehicle status from car',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.force_refresh_from_car`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_refresh_from_server`, {
            type: 'state',
            common: {
                name: 'Force refresh vehicle status from server',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.force_refresh_from_server`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_refresh`, {
            type: 'state',
            common: {
                name: 'Force refresh vehicle status',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.force_refresh`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_update`, {
            type: 'state',
            common: {
                name: 'true = car, false = server',
                type: 'boolean',
                role: 'state',
                read: true,
                write: true,
                def: false,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.force_update`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_login`, {
            type: 'state',
            common: {
                name: 'Force login',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.force_login`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.force_location`, {
            type: 'state',
            common: {
                name: 'Force refresh vehicle location from car',
                type: 'boolean',
                role: 'button',
                read: true,
                write: true,
                def: true,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.force_location`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.batteryControlState12V`, {
            type: 'state',
            common: {
                name: 'Set battery monitoring',
                type: 'number',
                role: 'state',
                read: true,
                write: true,
                def: 65,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.batteryControlState12V`);
        //Charge
        await this.adapter.setObjectNotExistsAsync(`${vin}.control.charge_limit_slow`, {
            type: 'state',
            common: {
                name: 'Vehicle charge limit for slow charging',
                type: 'number',
                role: 'indicator',
                read: true,
                write: true,
                def: 100,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.charge_limit_slow`);

        await this.adapter.setObjectNotExistsAsync(`${vin}.control.charge_limit_fast`, {
            type: 'state',
            common: {
                name: 'Vehicle charge limit for fast charging',
                type: 'number',
                role: 'indicator',
                read: true,
                write: true,
                def: 100,
            },
            native: {},
        });
        this.adapter.subscribeStates(`${vin}.control.charge_limit_fast`);
    }

    /**
     * Creates all status-related ioBroker objects (location, odometer, etc.) for the given vehicle.
     *
     * @param {string} vin The vehicle identification number (VIN)
     * @returns {Promise<void>}
     */
    async setStatusObjects(vin) {
        await this.adapter.setObjectNotExistsAsync(`${vin}.lastInfoUpdate`, {
            type: 'state',
            common: {
                name: 'Date/Time of last information update',
                type: 'number',
                role: 'value.time',
                read: true,
                write: false
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.error_counter`, {
            type: 'state',
            common: {
                name: 'error_counter',
                type: 'number',
                role: 'state',
                read: true,
                write: false,
                def: 0,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatusRaw`, {
            type: 'channel',
            common: {
                name: 'Unformatted vehicle status',
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.general`, {
            type: 'channel',
            common: {
                name: 'General Information',
                write: false,
                read: true,
            },
            native: {},
        });
        //Bereich vehicleLocation

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleLocation`, {
            type: 'channel',
            common: {
                name: 'car location',
                write: false,
                read: true,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleLocation.lat`, {
            type: 'state',
            common: {
                name: 'Vehicle position latitude',
                type: 'number',
                role: 'value.gps.latitude',
                read: true,
                write: false,
                def: 0,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleLocation.lon`, {
            type: 'state',
            common: {
                name: 'Vehicle position longitude',
                type: 'number',
                role: 'value.gps.longitude',
                read: true,
                write: false,
                def: 0,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleLocation.speed`, {
            type: 'state',
            common: {
                name: 'Vehicle speed',
                type: 'number',
                role: 'value.speed',
                unit: 'km/h',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleLocation.position_url`, {
            type: 'state',
            common: {
                name: 'Position URL',
                type: 'string',
                role: 'text.url',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleLocation.position_text`, {
            type: 'state',
            common: {
                name: 'Position Text',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {},
        });

        //Bereich Odometer
        await this.adapter.setObjectNotExistsAsync(`${vin}.odometer`, {
            type: 'channel',
            common: {
                name: 'odometer',
                write: false,
                read: true,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.odometer.value`, {
            type: 'state',
            common: {
                name: 'Odometer value',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
                unit: 'Km',
            },
            native: {},
        });
    }

    /**
     * Creates all vehicle-status ioBroker objects (doors, battery, climate, etc.) for the given vehicle.
     *
     * @param {string} vin The vehicle identification number (VIN)
     * @returns {Promise<void>}
     */
    async setVehicleStatusObjects(vin) {
        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus`, {
            type: 'channel',
            common: {
                name: 'vehicleStatus',
                write: false,
                read: true,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.doorLock`, {
            type: 'state',
            common: {
                name: 'Vehicle doors locked',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.trunkOpen`, {
            type: 'state',
            common: {
                name: 'Trunk open',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.hoodOpen`, {
            type: 'state',
            common: {
                name: 'Hood open',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        //Doors open
        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.doorOpen`, {
            type: 'channel',
            common: {
                name: 'door status',
                write: false,
                read: true,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.doorOpen.frontLeft`, {
            type: 'state',
            common: {
                name: 'Door open front left open',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.doorOpen.frontRight`, {
            type: 'state',
            common: {
                name: 'Door open front right open',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.doorOpen.backLeft`, {
            type: 'state',
            common: {
                name: 'Door open back left open',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.doorOpen.backRight`, {
            type: 'state',
            common: {
                name: 'Door open back right open',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.airCtrlOn`, {
            type: 'state',
            common: {
                name: 'Vehicle air control',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.airTemp`, {
            type: 'state',
            common: {
                name: 'Vehicle air tempereature',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.smartKeyBatteryWarning`, {
            type: 'state',
            common: {
                name: 'Smart key battery Warning',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.washerFluidStatus`, {
            type: 'state',
            common: {
                name: 'Washer fluid status',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.breakOilStatus`, {
            type: 'state',
            common: {
                name: 'Breal oil status',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.steerWheelHeat`, {
            type: 'state',
            common: {
                name: 'Steer wheel heat',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.sideBackWindowHeat`, {
            type: 'state',
            common: {
                name: 'Side back window heat',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.dte`, {
            type: 'state',
            common: {
                name: 'Vehicle total available range',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
                unit: 'Km',
            },
            native: {},
        });
        if (this.adapter.config.motor == 'EV' || this.adapter.config.motor == 'HEV') {
            await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.evModeRange`, {
                type: 'state',
                common: {
                    name: 'Vehicle total available range for ev',
                    type: 'number',
                    role: 'indicator',
                    read: true,
                    write: false,
                    unit: 'Km',
                },
                native: {},
            });
        }
        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.gasModeRange`, {
            type: 'state',
            common: {
                name: 'Vehicle total available range for gas',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
                unit: 'Km',
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery`, {
            type: 'channel',
            common: {
                name: 'battery info',
                write: false,
                read: true,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.minutes_to_charged`, {
            type: 'state',
            common: {
                name: 'Vehicle minutes to charged',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,

            },
            native: {},
        });

        //Battery
        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.soc`, {
            type: 'state',
            common: {
                name: 'Vehicle battery state of charge',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.charge`, {
            type: 'state',
            common: {
                name: 'Vehicle charging',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.soh`, {
            type: 'state',
            common: {
                name: 'SoH',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.plugin`, {
            type: 'state',
            common: {
                name: 'Charger connected (UNPLUGED = 0, FAST = 1, PORTABLE = 2, STATION = 3)',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.soc-12V`, {
            type: 'state',
            common: {
                name: 'Vehicle 12v battery state of charge',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.state-12V`, {
            type: 'state',
            common: {
                name: 'Vehicle 12v battery State',
                type: 'number',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });

        await this.adapter.setObjectNotExistsAsync(`${vin}.vehicleStatus.battery.smartKeyBatteryWarning`, {
            type: 'state',
            common: {
                name: 'Key battery',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {},
        });
    }
}

module.exports = {
    Create_tools

};
