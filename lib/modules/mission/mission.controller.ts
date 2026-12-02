import Mission from "../../bin/models/mission";
import { Server } from '../../bin/server';
import { MOCKMISSIONS } from '../../bin/data/mockmissions';
import { SOCKET_MISSION_UPDATE } from "../../shared/constants.sockets";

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
        const rawCode = missions?.iccMissionCode;
        const iccMissionCode = typeof rawCode === 'string'
            ? rawCode.trim()
            : (rawCode ?? '');
        const returnedTime = parseReturnedTime(missions?.returnedTime);
        const newMission = new Mission({
            ...missions,
            iccMissionCode,
            returnedTime,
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

        if (Object.prototype.hasOwnProperty.call(changes, 'iccMissionCode')) {
            if (changes.iccMissionCode === undefined) {
                delete changes.iccMissionCode;
            } else if (changes.iccMissionCode === null) {
                changes.iccMissionCode = '';
            } else if (typeof changes.iccMissionCode === 'string') {
                changes.iccMissionCode = changes.iccMissionCode.trim();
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
