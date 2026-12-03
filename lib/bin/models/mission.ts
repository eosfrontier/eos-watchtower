import mongoose = require('mongoose');

export interface IMissionShuttle {
    shuttle: string;
    pilot1?: string;
    pilot2?: string;
}

export interface IMission extends mongoose.Document {
    _id: number;
    priority: number;
    creationtimestamp: number; // epoch
    type: string;
    goal: string;
    title: string;
    authorised: boolean;
    authorisedby?: string;
    colorcode: string;
    /*debriefagent?: string;*/
    xo: string;
    icdate: string; // string? Yup. In-game date.
    shuttle: string;
    pilot1?: string;
    pilot2?: string;
    shuttles?: IMissionShuttle[];
    status?: string;
    iccMissionCode?: string;
    departureTime: Date;
    returnedTime?: Date | null;
    delayed: boolean;
    editcounter: number;
};

export const MissionShuttleSchema = new mongoose.Schema({
    shuttle: { type: String, required: true, trim: true },
    pilot1: { type: String, required: false, default: '', trim: true },
    pilot2: { type: String, required: false, default: '', trim: true },
}, { _id: false });

export const MissionSchema = new mongoose.Schema({
    priority: { type: Number, required: true, min: 0, max: 20 },
    creationtimestamp: { type: Number, required: true },
    type: { type: String },
    goal: { type: String },
    title: { type: String },
    authorised: { type: Boolean },
    authorisedby: { type: String },
    colorcode: { type: String },
    xo: { type: String },
    icdate: { type: String },
    shuttle: { type: String },
    pilot1: { type: String, required: false, default: '', trim: true },
    pilot2: { type: String, required: false, default: '', trim: true },
    shuttles: { type: [MissionShuttleSchema], required: false, default: [] },
    status: { type: String, default: '' },
    iccMissionCode: { type: String, required: false, default: '', trim: true },
    departureTime: { type: Date },
    returnedTime: { type: Date, required: false, default: null },
    delayed: { type: Boolean },
    editcounter: { type: Number },
});

const Mission = mongoose.model('Mission', MissionSchema);
export default Mission;
