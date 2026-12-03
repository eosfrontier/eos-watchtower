import Mission, { IMissionShuttle } from "../../bin/models/mission";
import { Server } from '../../bin/server';
import { MOCKMISSIONS } from '../../bin/data/mockmissions';
import { SOCKET_MISSION_UPDATE } from "../../shared/constants.sockets";

const OPTIONAL_TRIMMED_STRING_FIELDS = ['iccMissionCode', 'pilot1', 'pilot2'];

const normalizeOptionalString = (value: any): string => {
    if (typeof value === 'string') {
        return value.trim();
    }
    return value ?? '';
};

const normalizeShuttles = (value: any): IMissionShuttle[] => {
    if (!Array.isArray(value)) {
        return [];
    }
    const normalized: IMissionShuttle[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const shuttle = normalizeOptionalString(entry.shuttle);
        if (!shuttle) {
            continue;
        }
        normalized.push({
            shuttle,
            pilot1: normalizeOptionalString(entry.pilot1),
            pilot2: normalizeOptionalString(entry.pilot2),
        });
    }
    return normalized;
};

const parseReturnedTime = (value: any): Date | null => {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'string' && value.trim() === '') {
        return null;
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
        const parsed = new Date(value);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    return null;
};

export class MissionController {

    public static init(): void { }

    public createMission(mission: any): void {
        MissionController.createMissionInDB(mission);
    }

    private static createMissionInDB(missions): void {
        const newMission = new Mission({
            ...missions,
            iccMissionCode: normalizeOptionalString(missions?.iccMissionCode),
            pilot1: normalizeOptionalString(missions?.pilot1),
            pilot2: normalizeOptionalString(missions?.pilot2),
            shuttles: normalizeShuttles(missions?.shuttles),
            returnedTime: parseReturnedTime(missions?.returnedTime),
        });
        newMission.save(() => {
            MissionController.emitOnMissionChanges();
        });
    }

    public deleteMission(mission: any): void {
        Mission.deleteOne(mission, () => {
            MissionController.emitOnMissionChanges();
        });
    }

    public async updateMission(mission: any): Promise<void> {
        // await Mission.updateOne( { _id: mission._id }, () => {
        //     MissionController.emitOnMissionChanges();
        // });

        const target = { _id: mission._id }
        const changes = { ...mission }
        delete changes._id

        for (const field of OPTIONAL_TRIMMED_STRING_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(changes, field)) {
                if (changes[field] === undefined) {
                    delete changes[field];
                } else {
                    changes[field] = normalizeOptionalString(changes[field]);
                }
            }
        }

        if (Object.prototype.hasOwnProperty.call(changes, 'shuttles')) {
            if (changes.shuttles === undefined) {
                delete changes.shuttles;
            } else if (changes.shuttles === null) {
                changes.shuttles = [];
            } else if (Array.isArray(changes.shuttles)) {
                changes.shuttles = normalizeShuttles(changes.shuttles);
            } else {
                delete changes.shuttles;
            }
        }

        const hasReturnedTime =
            Object.prototype.hasOwnProperty.call(changes, 'returnedTime') &&
            changes.returnedTime !== undefined;

        if (hasReturnedTime) {
            const rawReturnedTime = changes.returnedTime;
            if (
                rawReturnedTime === null ||
                (typeof rawReturnedTime === 'string' && rawReturnedTime.trim() === '')
            ) {
                changes.returnedTime = null;
            } else {
                const parsedReturnedTime = parseReturnedTime(rawReturnedTime);
                if (parsedReturnedTime) {
                    changes.returnedTime = parsedReturnedTime;
                } else {
                    delete changes.returnedTime;
                }
            }
        } else {
            delete changes.returnedTime;
            if (
                typeof changes.status === 'string' &&
                changes.status.trim().toLowerCase() === 'returned'
            ) {
                const existing = await Mission.findOne(target);
                if (!existing || !existing.returnedTime) {
                    changes.returnedTime = new Date();
                }
            }
        }

        await Mission.findOneAndUpdate(target, changes, { 
            returnOriginal: false,
            useFindAndModify: false
        }, () => {
            MissionController.emitOnMissionChanges();
        });
    }

    private static async emitOnMissionChanges(): Promise<void> {
        console.log('SocketUpdate: Mission Board updated');
        if(Server.socketio()) {
            Server.socketio().sockets.emit(SOCKET_MISSION_UPDATE);
        }
    }

    getAllMissionsFromDB = async (req, res) => {
        Mission.find((err: any, missions: any) => {
            // return missions;
        }).then((missions: any) => {
            res.json(missions);
        }).catch((err) => {
            res.status(400);
            res.json([]);
        });
    }

}
